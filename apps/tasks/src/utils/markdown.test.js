import { describe, it, expect } from 'vitest';
import DOMPurify from 'dompurify';
import { renderMarkdown, toggleMarkdownTaskCheckbox } from '../utils/markdown.js';

describe('renderMarkdown', () => {
  it('renders empty string for null/undefined input', () => {
    expect(renderMarkdown(null)).toBe('');
    expect(renderMarkdown(undefined)).toBe('');
    expect(renderMarkdown('')).toBe('');
  });

  it('renders bold text', () => {
    const html = renderMarkdown('**bold text**');
    expect(html).toContain('<strong>bold text</strong>');
  });

  it('renders italic text', () => {
    const html = renderMarkdown('*italic text*');
    expect(html).toContain('<em>italic text</em>');
  });

  it('renders links', () => {
    const html = renderMarkdown('[example](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('>example</a>');
  });

  it('renders code blocks', () => {
    const html = renderMarkdown('```\nconst x = 1;\n```');
    expect(html).toContain('<pre>');
    expect(html).toContain('<code>');
    expect(html).toContain('const x = 1;');
  });

  it('renders inline code', () => {
    const html = renderMarkdown('use `const` keyword');
    expect(html).toContain('<code>const</code>');
  });

  it('renders unordered lists', () => {
    const html = renderMarkdown('- item 1\n- item 2');
    expect(html).toContain('<ul>');
    expect(html).toContain('<li>item 1</li>');
    expect(html).toContain('<li>item 2</li>');
  });

  it('renders ordered lists', () => {
    const html = renderMarkdown('1. first\n2. second');
    expect(html).toContain('<ol>');
    expect(html).toContain('<li>first</li>');
  });

  it('renders headers', () => {
    const html = renderMarkdown('# H1\n## H2\n### H3');
    expect(html).toContain('<h1>H1</h1>');
    expect(html).toContain('<h2>H2</h2>');
    expect(html).toContain('<h3>H3</h3>');
  });

  it('renders blockquotes', () => {
    const html = renderMarkdown('> quoted text');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('quoted text');
  });

  it('renders GFM task checkboxes', () => {
    const html = renderMarkdown('- [x] done\n- [ ] todo');
    expect(html).toContain('type="checkbox"');
  });

  it('sanitizes XSS attacks', () => {
    const html = renderMarkdown('<script>alert("xss")</script>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('alert');
  });

  it('sanitizes event handler attributes', () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">');
    expect(html).not.toContain('onerror');
  });

  it('allows safe anchor tags with target', () => {
    const html = renderMarkdown('[link](https://safe.com)');
    expect(html).toContain('<a');
    expect(html).toContain('href="https://safe.com"');
  });

  it('renders tables (GFM)', () => {
    const md = '| Col A | Col B |\n| --- | --- |\n| val1 | val2 |';
    const html = renderMarkdown(md);
    expect(html).toContain('<table>');
    expect(html).toContain('<th>Col A</th>');
    expect(html).toContain('<td>val1</td>');
  });

  it('handles plain text without errors', () => {
    const html = renderMarkdown('just plain text');
    expect(html).toContain('just plain text');
  });
});

describe('dompurify advisory shapes (task 1cbf0b19)', () => {
  // GHSA-55q2-fjhq-7xh7: an IN_PLACE hook that removes a node leaves the
  // detached subtree executable.
  // GHSA-c2j3-45gr-mqc4: CUSTOM_ELEMENT_HANDLING bypasses afterSanitizeElements.
  // Both are fixed in dompurify >= 3.4.19. The floor is pinned here so a
  // downgrade fails in CI rather than in a browser.
  const MINIMUM_VERSION = '3.4.19';

  const versionAtLeast = (actual, minimum) => {
    const a = actual.split('.').map(Number);
    const b = minimum.split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      const left = a[i] ?? 0;
      const right = b[i] ?? 0;
      if (left > right) return true;
      if (left < right) return false;
    }
    return true;
  };

  it('runs a dompurify that fixes the IN_PLACE and CUSTOM_ELEMENT_HANDLING advisories', () => {
    expect(DOMPurify.version).toBeTruthy();
    expect(versionAtLeast(DOMPurify.version, MINIMUM_VERSION)).toBe(true);
  });

  it('leaves no armed handler on a subtree removed by an IN_PLACE hook', () => {
    const container = document.createElement('div');
    container.innerHTML = '<div id="keep"><img id="victim" src="x" onerror="alert(1)"></div>';
    document.body.appendChild(container);

    const victim = container.querySelector('#victim');
    expect(victim).toBeTruthy();

    DOMPurify.sanitize(container, {
      IN_PLACE: true,
      afterSanitizeElements: (node) => {
        // Remove the parent of the image. The removed subtree must not stay
        // executable: this is exactly the advisory's shape.
        if (node.tagName === 'DIV' && node.id === 'keep') node.remove();
      },
    });

    const detached = victim.closest('div') || victim.parentElement;
    const detachedHtml = detached ? detached.innerHTML : '';
    expect(detachedHtml).not.toMatch(/\sonerror\s*=/i);
    expect(victim.getAttribute('onerror')).toBeNull();

    document.body.removeChild(container);
  });

  it('never lets a custom element carry an event handler', () => {
    const html = DOMPurify.sanitize('<my-widget onclick="alert(1)">x</my-widget>', {
      CUSTOM_ELEMENT_HANDLING: {
        tagNameCheck: /^my-/,
        attributeNameCheck: /^data-.*$/,
        allowCustomizedBuiltInElements: false,
      },
    });

    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).toContain('my-widget');
  });

  it('never emits a javascript: URL from rendered markdown', () => {
    const html = renderMarkdown('[click](javascript:alert(1))');
    expect(html.toLowerCase()).not.toContain('javascript:');
  });

  it('does not allow custom elements through the markdown allow-list', () => {
    const html = renderMarkdown('<my-widget onclick="alert(1)">x</my-widget>');
    expect(html).not.toMatch(/<my-widget/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });
});

describe('toggleMarkdownTaskCheckbox', () => {
  it('toggles the requested markdown task-list checkbox', () => {
    expect(toggleMarkdownTaskCheckbox('- [ ] first\n- [x] second', 0, true)).toBe('- [x] first\n- [x] second');
    expect(toggleMarkdownTaskCheckbox('- [ ] first\n- [x] second', 1, false)).toBe('- [ ] first\n- [ ] second');
  });

  it('preserves non-checkbox lines and returns original text when index is missing', () => {
    const markdown = 'Intro\n- [ ] task\nOutro';
    expect(toggleMarkdownTaskCheckbox(markdown, 4, true)).toBe(markdown);
  });
});
