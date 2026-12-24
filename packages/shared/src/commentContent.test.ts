import { describe, expect, it } from 'vitest';
import { commentExcerpt, commentMentionIds, commentPlainText, isEmptyCommentBody, sanitizeCommentHtml } from './commentContent.js';

describe('sanitizeCommentHtml', () => {
  it('lässt Editor-Inhalte unverändert', () => {
    const html = '<p>Hallo <strong>fett</strong> <em>kursiv</em> <s>weg</s> <code>x</code></p><ul><li><p>eins</p></li></ul><ol start="3"><li><p>drei</p></li></ol><blockquote><p>zitat</p></blockquote><pre><code>a &lt; b</code></pre><p>a<br>b</p>';
    expect(sanitizeCommentHtml(html)).toBe(html);
  });
  it('entfernt Skripte, Ereignisse und fremde Attribute', () => {
    expect(sanitizeCommentHtml('<p onclick="x()" class="a">Hi<script>alert(1)</script><img src=x onerror=alert(1)></p>')).toBe('<p>Hi</p>');
    expect(sanitizeCommentHtml('<iframe src="//x"></iframe><style>p{}</style><p>ok</p>')).toBe('<p>ok</p>');
    expect(sanitizeCommentHtml('<svg><script>1</script></svg>ok')).toBe('ok');
  });
  it('prüft Links', () => {
    expect(sanitizeCommentHtml('<a href="https://kaba.de/?a=1&amp;b=2" target="_self">x</a>')).toBe('<a href="https://kaba.de/?a=1&amp;b=2" rel="noopener noreferrer nofollow" target="_blank">x</a>');
    expect(sanitizeCommentHtml('<a href="java&#x09;script:alert(1)">x</a>')).toBe('x');
    expect(sanitizeCommentHtml('<a href=" JaVaScRiPt:alert(1)">x</a>')).toBe('x');
    expect(sanitizeCommentHtml('<a href="data:text/html,1">x</a>')).toBe('x');
    expect(sanitizeCommentHtml('<a href="mailto:a@b.de">m</a>')).toContain('href="mailto:a@b.de"');
  });
  it('behält Erwähnungen mit Personen-ID', () => {
    const out = sanitizeCommentHtml('<p><span data-type="mention" data-mention="u_123-x" data-label="Anna" style="color:red">@Anna</span> und <span class="x">frei</span></p>');
    expect(out).toBe('<p><span data-mention="u_123-x" data-label="Anna">@Anna</span> und frei</p>');
    expect(sanitizeCommentHtml('<span data-mention="a&quot; onclick=&quot;x">@x</span>')).toBe('@x');
  });
  it('schließt offene und ignoriert verwaiste Elemente', () => {
    expect(sanitizeCommentHtml('<p><strong>offen')).toBe('<p><strong>offen</strong></p>');
    expect(sanitizeCommentHtml('</p>text</em>')).toBe('text');
    expect(sanitizeCommentHtml('<p><b>a</p>b')).toBe('<p><strong>a</strong></p>b');
    expect(sanitizeCommentHtml('1 < 2 > 0 & so')).toBe('1 &lt; 2 &gt; 0 &amp; so');
    expect(sanitizeCommentHtml('<p title="a>b">x</p>')).toBe('<p>x</p>');
  });
});

describe('Kommentartext', () => {
  const html = '<p>Hallo <span data-mention="u1" data-label="Anna">@Anna</span> &amp; <span data-mention="u2">@Ben</span>,</p><ul><li><p>eins</p></li><li><p>zwei</p></li></ul><p>a&nbsp;b<br>c <span data-mention="u1">@Anna</span></p>';
  it('findet Erwähnungen per ID', () => {
    expect(commentMentionIds(html)).toEqual(['u1', 'u2']);
  });
  it('macht lesbaren Text', () => {
    expect(commentPlainText(html, 2)).toBe('Hallo @Anna & @Ben,\n• eins\n• zwei\n\na b\nc @Anna');
    expect(commentPlainText('  <b>roh</b> ', 1)).toBe('<b>roh</b>');
  });
  it('Auszug und Leere', () => {
    expect(commentExcerpt('<p></p>', 2, [{ isImage: true }, { isImage: false }, { isImage: false }])).toBe('[1 Bild, 2 Dateien]');
    expect(commentExcerpt(`<p>${'x'.repeat(200)}</p>`, 2).length).toBe(140);
    expect(isEmptyCommentBody('<p> </p><p><br></p>', 2)).toBe(true);
    expect(isEmptyCommentBody('<p><span data-mention="u1">@A</span></p>', 2)).toBe(false);
  });
});
