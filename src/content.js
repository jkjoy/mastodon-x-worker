import { convert } from "html-to-text";
import twitterText from "twitter-text";

const { parseTweet, extractUrlsWithIndices } = twitterText;
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

export function statusText(status) {
  const text = convert(status.content || "", {
    wordwrap: false,
    preserveNewlines: true,
    selectors: [
      { selector: "a", options: { hideLinkHrefIfSameAsText: true, linkBrackets: false } },
      { selector: "img", format: "skip" },
    ],
  }).trim();
  const warning = (status.spoiler_text || "").trim();
  return (warning ? `【CW：${warning}】${text ? `\n\n${text}` : ""}` : text).normalize("NFC");
}

function atomicUnits(text) {
  const units = [];
  const urls = extractUrlsWithIndices(text).map(({ indices }) => indices);
  for (const match of text.matchAll(/https?:\/\/[^\s<>"\u0000-\u001f\u007f。！？；，、（）【】《》“”‘’]+/giu)) {
    urls.push([match.index, match.index + match[0].length]);
  }
  urls.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let offset = 0;
  for (const [start, end] of urls) {
    if (start < offset) continue;
    for (const { segment } of graphemes.segment(text.slice(offset, start))) units.push(segment);
    units.push(text.slice(start, end));
    offset = end;
  }
  for (const { segment } of graphemes.segment(text.slice(offset))) units.push(segment);
  return units;
}

export function splitText(text, maxLength = 280) {
  if (!text.trim()) return [];
  const units = atomicUnits(text.normalize("NFC"));
  const parts = [];
  let start = 0;
  while (start < units.length) {
    let end = start;
    let lastSpace = -1;
    let candidate = "";
    while (end < units.length) {
      const next = candidate + units[end];
      if (parseTweet(next).weightedLength > maxLength) break;
      candidate = next;
      end += 1;
      if (/^\s+$/u.test(units[end - 1]) && candidate.trim()) lastSpace = end;
    }
    if (end === start) throw new RangeError("A URL or grapheme exceeds the post length limit");
    const cut = end < units.length && lastSpace > start ? lastSpace : end;
    const part = units.slice(start, cut).join("");
    if (!part.trim()) throw new RangeError("Too much consecutive whitespace to split into posts");
    parts.push(part);
    start = cut;
  }
  return parts;
}
