import test from "node:test";
import assert from "node:assert/strict";
import twitterText from "twitter-text";
import { statusText, splitText } from "../src/content.js";

const { parseTweet, extractUrlsWithIndices } = twitterText;

test("Mastodon HTML keeps paragraph breaks, entities and full shortened links", () => {
  const text = statusText({
    content: '<p>咖啡 &amp; 自行车<br>第二行</p><p><a href="https://example.com/posts/123"><span class="invisible">https://</span>example.com/<span class="ellipsis">posts</span><span class="invisible">/123</span></a></p>',
  });
  assert.equal(text, "咖啡 & 自行车\n第二行\n\nhttps://example.com/posts/123");
});

test("a link with a different label retains its destination", () => {
  assert.equal(statusText({ content: '<p>看<a href="https://example.com/full">全文</a></p>' }), "看全文 https://example.com/full");
});

test("visually shortened Mastodon link retains its full href", () => {
  const url = "https://example.com/very/long/path/to/article";
  const text = statusText({ content: `<p><a href="${url}"><span class="invisible">https://</span><span class="ellipsis">example.com/very/long/path</span></a></p>` });
  assert.ok(text.includes(url));
});

test("content warning is preserved and Unicode is NFC normalized", () => {
  assert.equal(statusText({ content: "<p>cafe\u0301</p>", spoiler_text: " 剧透 " }), "【CW：剧透】\n\ncafé");
});

test("CJK text uses X weighted length and no characters are lost", () => {
  const text = "示例文本".repeat(90);
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => parseTweet(part).valid));
  assert.equal(parseTweet(parts[0]).weightedLength, 280);
});

test("URL is never split and uses X's fixed URL weight", () => {
  const url = `https://example.com/${"long-path/".repeat(45)}`;
  const text = `${"开".repeat(135)} ${url} ${"后".repeat(30)}`;
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.equal(parts.filter((part) => part.includes(url)).length, 1);
  assert.ok(parts.every((part) => parseTweet(part).valid));
  assert.equal(extractUrlsWithIndices(parts.join("")).length, 1);
});

test("URLs after astral Unicode use the correct UTF-16 positions", () => {
  const url = "https://example.com/a";
  const text = `😀👨‍👩‍👧‍👦 ${url} 继续骑车`;
  assert.deepEqual(splitText(text), [text]);
});

test("a raw Unicode URL path stays intact even when twitter-text recognizes only its prefix", () => {
  const url = "https://例子.com/骑车/你好?城市=北京";
  const text = `${"前".repeat(135)} ${url} ${"后".repeat(30)}`;
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.equal(parts.filter((part) => part.includes(url)).length, 1);
  assert.ok(parts.every((part) => parseTweet(part).valid));
});

test("leading, trailing and segment-boundary whitespace is not discarded", () => {
  const text = `  ${"hello ".repeat(70)}\n最后一行  `;
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((part) => part.trim() && parseTweet(part).valid));
});

test("ZWJ and skin-tone emoji remain complete graphemes", () => {
  const emoji = "👨‍👩‍👧‍👦";
  const text = `${emoji.repeat(160)}🙋🏽`;
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.equal(parts[0], emoji.repeat(140));
  assert.ok(parts.every((part) => parseTweet(part).valid));
});

test("prefers word boundaries and keeps newlines and spaces", () => {
  const text = "A morning ride\nA very quiet road\nThe end";
  const parts = splitText(text, 20);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((part) => parseTweet(part).weightedLength <= 20));
  assert.equal(parts[0], "A morning ride\nA ");
});

test("blank text emits no posts", () => {
  assert.deepEqual(splitText(""), []);
  assert.deepEqual(splitText(" \n\t"), []);
});
