import { useCallback, useRef } from "react";
import { EditorContent, type Editor as TipTapEditor } from "@tiptap/react";
import TableBubbleMenu from "./TableBubbleMenu";
import "./styles.css";

interface EditorProps {
  editor: TipTapEditor | null;
}

export default function Editor({ editor }: EditorProps) {
  const blankClick = useRef(false);
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      // A drag across the editor boundary can dispatch a click on the wrapper.
      const shouldFocusEnd = blankClick.current && event.target === event.currentTarget;
      blankClick.current = false;
      if (shouldFocusEnd) {
        editor?.commands.focus("end");
      }
    },
    [editor],
  );

  return (
    <div
      className="flex-1 cursor-text overflow-y-auto px-4 py-3"
      onMouseDown={(event) => {
        blankClick.current = event.button === 0 && event.target === event.currentTarget;
      }}
      onMouseUp={(event) => {
        if (event.target !== event.currentTarget) {
          blankClick.current = false;
        }
      }}
      onClick={handleClick}
    >
      {editor && <TableBubbleMenu editor={editor} />}
      <EditorContent editor={editor} />
    </div>
  );
}
