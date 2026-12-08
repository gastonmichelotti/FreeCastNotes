import { useEditor, EditorContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import Image from '@tiptap/extension-image'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableCell } from '@tiptap/extension-table-cell'
import { TableHeader } from '@tiptap/extension-table-header'
import { useCallback, useEffect, useRef, useState } from 'react'
// Same Markdown <-> editor converters the macOS app uses, so a web save
// produces the same Markdown the app would write to the vault.
import { markdownToHtml } from '../../../../src/lib/import'
import { jsonToMarkdown, type TipTapNode } from '../../../../src/lib/markdown'
import type { NoteData } from '../types'
import EditorToolbar from './EditorToolbar'

const AUTOSAVE_DELAY_MS = 1500

// The app's ResizableImage keeps a `width` attribute that jsonToMarkdown
// serializes as <img width>; keep it here so web edits don't drop sizes.
const ImageWithWidth = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: (el) => {
          const w = el.getAttribute('width')
          return w ? parseInt(w, 10) || null : null
        },
        renderHTML: (attrs) => (attrs.width ? { width: attrs.width } : {}),
      },
    }
  },
})

interface Props {
  note: NoteData
  onSaved: (note: NoteData) => void
}

export default function NoteEditView({ note, onSaved }: Props) {
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirtyRef = useRef(false)

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: false, underline: false }),
      Underline,
      Link.configure({ openOnClick: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Table,
      TableRow,
      TableCell,
      TableHeader,
      ImageWithWidth.configure({ inline: false, allowBase64: true }),
    ],
    content: markdownToHtml(note.content ?? ''),
    onUpdate: () => { dirtyRef.current = true; setDirty(true) },
  })

  const save = useCallback(async () => {
    if (!editor) return
    if (timer.current) clearTimeout(timer.current)
    setSaving(true)
    setSaveError(null)
    const content = jsonToMarkdown(editor.getJSON() as TipTapNode)
    try {
      const res = await fetch(`/api/notes/${note.slug}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
        keepalive: true,
      })
      if (!res.ok) throw new Error(res.status === 429 ? 'Too many saves, try again in a minute' : 'Save failed')
      const data = (await res.json()) as { ok: boolean; updatedAtMs: number }
      dirtyRef.current = false
      setDirty(false)
      onSaved({ ...note, content, updatedAtMs: data.updatedAtMs })
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }, [editor, note, onSaved])

  // Auto-save after 2s idle (quickstart §5).
  useEffect(() => {
    if (!dirty || saving) return
    timer.current = setTimeout(() => { void save() }, AUTOSAVE_DELAY_MS)
    return () => { if (timer.current) clearTimeout(timer.current) }
  }, [dirty, saving, save])

  // Don't lose edits when the tab is hidden or closed: flush immediately.
  useEffect(() => {
    const flush = () => { if (dirtyRef.current) void save() }
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [save])

  return (
    <div style={{ maxWidth: 1240, margin: '0 auto', padding: '1.5rem 2rem 3rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
        <h1 style={{ fontSize: '1.5rem', color: '#e5e5e7' }}>{note.title}</h1>
        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
          <span style={{ color: '#666', fontSize: '0.8rem' }}>{saving ? 'Saving…' : dirty ? 'Unsaved changes' : 'Saved'}</span>
          <a href={`/${note.slug}`} style={{ color: '#a0a0a0', fontSize: '0.875rem' }}>View</a>
          <button
            onClick={() => { void save() }}
            disabled={saving}
            style={{
              padding: '0.4rem 1rem',
              background: saving ? '#333' : '#3b82f6',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              cursor: saving ? 'not-allowed' : 'pointer',
              fontSize: '0.875rem',
            }}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
      {saveError && <p style={{ color: '#f87171', marginBottom: '1rem', fontSize: '0.875rem' }}>{saveError}</p>}
      <div className="hub-editor" style={{ background: '#2a2a2a', borderRadius: 8, minHeight: 'calc(100vh - 150px)' }}>
        {editor && <EditorToolbar editor={editor} />}
        <div style={{ padding: '1rem' }}>
          <EditorContent editor={editor} />
        </div>
      </div>
    </div>
  )
}
