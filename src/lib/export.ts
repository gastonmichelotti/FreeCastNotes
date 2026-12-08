import { bridge } from "./bridge";
import type { Editor } from "@tiptap/react";
import { jsonToMarkdown } from "./markdown";

export { jsonToMarkdown, type TipTapNode } from "./markdown";

/** Copy plain text to clipboard */
export async function copyAsPlainText(editor: Editor): Promise<void> {
  const text = editor.getText();
  await navigator.clipboard.writeText(text);
}

/** Copy HTML to clipboard */
export async function copyAsHTML(editor: Editor): Promise<void> {
  const html = editor.getHTML();
  await navigator.clipboard.writeText(html);
}

/** Copy Markdown to clipboard (with optional YAML frontmatter for tags) */
export async function copyAsMarkdown(
  editor: Editor,
  tags: string[] = [],
): Promise<void> {
  const json = editor.getJSON();
  const md = withTagFrontmatter(jsonToMarkdown(json), tags);
  await navigator.clipboard.writeText(md);
}

/** Export note to file via save dialog */
export async function exportToFile(
  editor: Editor,
  format: "md" | "html" | "txt",
  tags: string[] = [],
): Promise<boolean> {
  let content: string;
  let extension: string;
  let filterName: string;

  switch (format) {
    case "md":
      content = withTagFrontmatter(jsonToMarkdown(editor.getJSON()), tags);
      extension = "md";
      filterName = "Markdown";
      break;
    case "html":
      content = editor.getHTML();
      extension = "html";
      filterName = "HTML";
      break;
    case "txt":
      content = editor.getText();
      extension = "txt";
      filterName = "Plain Text";
      break;
  }

  return bridge.exportFile(content, extension, filterName);
}

// --- Helpers ---

function withTagFrontmatter(md: string, tags: string[]): string {
  if (!tags.length) return md;
  return `---\ntags: [${tags.join(", ")}]\n---\n\n${md}`;
}
