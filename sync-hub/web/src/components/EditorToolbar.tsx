import type { Editor } from '@tiptap/react'
import { useEditorState } from '@tiptap/react'
import type { ReactNode } from 'react'

interface ButtonProps {
  label: string
  title: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children?: ReactNode
}

function Btn({ label, title, active, disabled, onClick, children }: ButtonProps) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      // Keep the editor selection: don't let the button steal focus on mousedown.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`tb-btn${active ? ' is-active' : ''}`}
    >
      {children ?? label}
    </button>
  )
}

const Sep = () => <span className="tb-sep" aria-hidden="true" />

export default function EditorToolbar({ editor }: { editor: Editor }) {
  // Re-render only when the formatting state under the cursor changes.
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      link: e.isActive('link'),
      h1: e.isActive('heading', { level: 1 }),
      h2: e.isActive('heading', { level: 2 }),
      h3: e.isActive('heading', { level: 3 }),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  })

  function setLink() {
    const previous = editor.getAttributes('link').href as string | undefined
    const url = window.prompt('Link URL (leave empty to remove)', previous ?? 'https://')
    if (url === null) return
    const chain = editor.chain().focus().extendMarkRange('link')
    if (url.trim() === '') chain.unsetLink().run()
    else chain.setLink({ href: url.trim() }).run()
  }

  const c = () => editor.chain().focus()

  return (
    <div className="tb" role="toolbar" aria-label="Formatting">
      <Btn label="↶" title="Undo (⌘Z)" disabled={!s.canUndo} onClick={() => c().undo().run()} />
      <Btn label="↷" title="Redo (⇧⌘Z)" disabled={!s.canRedo} onClick={() => c().redo().run()} />
      <Sep />
      <Btn label="H1" title="Heading 1" active={s.h1} onClick={() => c().toggleHeading({ level: 1 }).run()} />
      <Btn label="H2" title="Heading 2" active={s.h2} onClick={() => c().toggleHeading({ level: 2 }).run()} />
      <Btn label="H3" title="Heading 3" active={s.h3} onClick={() => c().toggleHeading({ level: 3 }).run()} />
      <Sep />
      <Btn label="B" title="Bold (⌘B)" active={s.bold} onClick={() => c().toggleBold().run()}><b>B</b></Btn>
      <Btn label="I" title="Italic (⌘I)" active={s.italic} onClick={() => c().toggleItalic().run()}><i>I</i></Btn>
      <Btn label="U" title="Underline (⌘U)" active={s.underline} onClick={() => c().toggleUnderline().run()}><u>U</u></Btn>
      <Btn label="S" title="Strikethrough" active={s.strike} onClick={() => c().toggleStrike().run()}><s>S</s></Btn>
      <Btn label="</>" title="Inline code" active={s.code} onClick={() => c().toggleCode().run()} />
      <Btn label="Link" title="Link" active={s.link} onClick={setLink} />
      <Sep />
      <Btn label="• List" title="Bullet list" active={s.bullet} onClick={() => c().toggleBulletList().run()} />
      <Btn label="1. List" title="Numbered list" active={s.ordered} onClick={() => c().toggleOrderedList().run()} />
      <Btn label="☑ Tasks" title="Task list" active={s.task} onClick={() => c().toggleTaskList().run()} />
      <Sep />
      <Btn label="❝" title="Quote" active={s.quote} onClick={() => c().toggleBlockquote().run()} />
      <Btn label="{ }" title="Code block" active={s.codeBlock} onClick={() => c().toggleCodeBlock().run()} />
      <Btn label="―" title="Divider" onClick={() => c().setHorizontalRule().run()} />
      <Btn
        label="Table"
        title={s.table ? 'Delete table' : 'Insert table'}
        active={s.table}
        onClick={() =>
          s.table ? c().deleteTable().run() : c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
      />
    </div>
  )
}
