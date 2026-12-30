const postFields = 'id status externalLink';

async function request(key, url, body, timeout = 20_000, headers = {}) {
  if (!key) throw new Error('Buffer API key is not configured');
  return fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout), redirect: 'error',
  });
}

function graphql(env, query, input) {
  return request(env.BUFFER_API_KEY, 'https://api.buffer.com', { query, variables: { input } });
}

export async function bufferImages(env, images) {
  if (images.length > 4) throw new Error('Buffer supports up to four images per X post');
  if (!images.length) return [];
  const organizationId = env.BUFFER_ORGANIZATION_ID;
  if (!organizationId) throw new Error('Buffer organization is not configured');
  const uploads = await Promise.all(images.map(async image => {
    const url = new URL(image.url);
    if (url.protocol !== 'https:') throw new Error('Image URL must use HTTPS');
    const name = decodeURIComponent(url.pathname.split('/').at(-1));
    const response = await request(env.BUFFER_API_KEY, 'https://uploads.buffer.com/uploads/url', {
      url: url.href, metadata: { name, organizationId },
    }, 40_000, { Prefer: 'wait=30' });
    if (!response.ok) throw new Error(`Buffer image upload rejected (${response.status})`);
    const asset = await response.json();
    if (!asset.id || !['ready', 'processing'].includes(asset.status)) throw new Error('Buffer did not accept an image');
    return asset;
  }));

  let pending = uploads.filter(asset => asset.status === 'processing').map(asset => asset.id);
  for (const delay of [5000, 10_000, 20_000]) {
    if (!pending.length) break;
    await new Promise(resolve => setTimeout(resolve, delay));
    const response = await graphql(env, `query($input: AssetsInput!) {
      assets(input: $input) { edges { node { id status } } }
    }`, { organizationId, ids: pending });
    if (!response.ok) throw new Error(`Buffer could not check uploaded images (${response.status})`);
    const { data, errors } = await response.json();
    if (errors?.length || !data?.assets?.edges) throw new Error('Buffer could not check uploaded images');
    const statuses = new Map(data.assets.edges.map(({ node }) => [node.id, node.status]));
    if (pending.some(id => statuses.get(id) === 'failed')) throw new Error('Buffer could not process an image');
    pending = pending.filter(id => statuses.get(id) !== 'ready');
  }
  if (pending.length) throw new Error('Buffer images are still processing');

  return uploads.map((asset, index) => {
    const description = images[index].description;
    return { image: { id: asset.id, ...(description ? { metadata: { altText: [...description].slice(0, 1000).join('') } } : {}) } };
  });
}

export async function createBufferPost(env, parts, assets) {
  const input = { channelId: env.BUFFER_CHANNEL_ID, schedulingType: 'automatic', mode: 'shareNow', text: parts[0], assets };
  if (parts.length > 1) {
    input.metadata = { twitter: { thread: parts.map((text, index) => index === 0 ? { text, assets } : { text }) } };
  }
  const response = await graphql(env, `mutation($input: CreatePostInput!) {
    createPost(input: $input) {
      __typename
      ... on PostActionSuccess { post { ${postFields} } }
    }
  }`, input);
  if (!response.ok) {
    const reason = `Buffer post request rejected (${response.status})`;
    if (response.status >= 400 && response.status < 500 && response.status !== 408) return { rejected: reason };
    throw new Error(reason);
  }
  const { data, errors } = await response.json();
  const result = data?.createPost;
  if (result?.post?.id) return { post: result.post };
  const rejection = {
    InvalidInputError: 'Buffer rejected the content',
    LimitReachedError: 'Buffer publishing limit reached',
    UnauthorizedError: 'Buffer API key cannot publish to this channel',
    NotFoundError: 'Buffer channel not found',
  }[result?.__typename];
  if (rejection) return { rejected: rejection };
  if (errors?.some(error => ['GRAPHQL_PARSE_FAILED', 'GRAPHQL_VALIDATION_FAILED', 'BAD_USER_INPUT'].includes(error.extensions?.code))) {
    return { rejected: 'Buffer rejected the publish request parameters' };
  }
  throw new Error('Buffer did not confirm whether it accepted the post');
}

export async function getBufferPost(env, id) {
  const response = await graphql(env, `query($input: PostInput!) { post(input: $input) { ${postFields} } }`, { id });
  if (!response.ok) throw new Error(`Buffer post status request rejected (${response.status})`);
  const { data, errors } = await response.json();
  if (errors?.length || data?.post?.id !== id) throw new Error('Buffer post status is unavailable');
  return data.post;
}
