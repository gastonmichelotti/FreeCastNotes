import { useMemo } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { NoteData } from '../types'

interface Props {
  note: NoteData
}

export default function NoteReadView({ note }: Props) {
  const dateStr = note.updatedAtMs
    ? new Date(note.updatedAtMs).toLocaleDateString(undefined, { dateStyle: 'long' })
    : ''

  // Note content is user-authored and public: never inject marked's output unsanitized.
  const bodyHtml = useMemo(
    () => DOMPurify.sanitize(marked(note.content ?? '', { gfm: true, breaks: false, async: false })),
    [note.content],
  )

  return (
    <div className="container">
      <h1>{note.title}</h1>
      {dateStr && <p className="meta">Updated {dateStr}</p>}
      <div className="prose" dangerouslySetInnerHTML={{ __html: bodyHtml }} />
      {note.editPermission && (
        <a className="edit-link" href={`/${note.slug}/edit`}>
          Edit this note
        </a>
      )}
    </div>
  )
}
