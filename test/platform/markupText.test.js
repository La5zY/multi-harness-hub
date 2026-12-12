// 验证新闻、记忆与摘要中的标签清理和正文保留
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { stripHtmlToText, parseFeedXml } = require("../../src/core/newsFeed");
const { withoutMarkupComments } = require("../../src/core/markupText");

test("news extracts visible text, preserving math, quoted attributes and neighboring words", () => {
  assert.equal(stripHtmlToText('2 < 3 <b title="one > zero">and</b> 6 > 4.'), "2 < 3 and 6 > 4.");
  assert.equal(stripHtmlToText("left<STYLE>irrelevant</STYLE  >middle<script>irrelevant</sCrIpT >right"), "left middle right");
  assert.equal(stripHtmlToText("outside<figure><figure>nested</figure>caption</figure>after"), "outside after");
  assert.equal(stripHtmlToText("<header>navigation</header> Body <aside>related</aside>", 200, true), "Body");
  assert.equal(stripHtmlToText("Use <code>&lt;script&gt;</code> in a tutorial."), "Use <script> in a tutorial.");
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


test("RSS HTML extracts visible examples in both CDATA and XML-escaped descriptions", () => {
  for (const body of [
    "<![CDATA[<p>Use <code>&lt;script&gt;</code>.</p>]]>",
    "&lt;p&gt;Use &lt;code&gt;&amp;lt;script&amp;gt;&lt;/code&gt;.&lt;/p&gt;",
  ]) {
    const rss = "<rss><item><title>Notes</title><link>https://example.org/</link><description>" +
      body + "</description></item></rss>";
    assert.equal(parseFeedXml(rss, {id:"example"})[0].summary, "Use <script>.");
  }
});
