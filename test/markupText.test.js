"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { stripHtmlToText, parseFeedXml } = require("../src/core/newsFeed");
const { withoutMarkupComments } = require("../src/core/markupText");

test("news extracts visible text, preserving math, quoted attributes and neighboring words", () => {
  assert.equal(stripHtmlToText('2 < 3 <b title="one > zero">and</b> 6 > 4.'), "2 < 3 and 6 > 4.");
  assert.equal(stripHtmlToText("left<STYLE>irrelevant</STYLE  >middle<script>irrelevant</sCrIpT >right"), "left middle right");
  assert.equal(stripHtmlToText("outside<figure><figure>nested</figure>caption</figure>after"), "outside after");
  assert.equal(stripHtmlToText("<header>navigation</header> Body <aside>related</aside>", 200, true), "Body");
  assert.equal(stripHtmlToText("Body<!-- truncated comment"), "Body");
  assert.equal(stripHtmlToText("Body<style>unfinished decoration"), "Body");
});

test("partial Markdown reads retain literal text around complete comments and omit an unfinished comment", () => {
  assert.equal(withoutMarkupComments("one<!-- first -->two<!-- second --!>three"), "one two three");
  assert.equal(withoutMarkupComments("before<!-- text without its ending"), "before ");
  assert.equal(withoutMarkupComments("x < y"), "x < y");
});

test("RSS preserves query strings and supports formatted link text, while rejecting invalid destinations", () => {
  const rss = link => '<rss><item><title>Release notes</title><link>' + link + '</link></item></rss>';
  const feed = { id: "project-news" };
  assert.equal(parseFeedXml(rss("<![CDATA[<b>https://example.org/post?a=1&amp;b=2</b>]]>"), feed)[0].url,
               "https://example.org/post?a=1&b=2");
  for (const invalid of ["https://two words.invalid", "file:///document.md", "httpsomething://example.org"]) {
    assert.deepEqual(parseFeedXml(rss(invalid), feed), []);
  }
});
