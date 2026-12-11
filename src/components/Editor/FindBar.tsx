import { useState, useRef, useEffect } from "react";
import type { Editor } from "@tiptap/react";
import type { SearchStorage } from "./extensions/SearchAndReplace";

interface FindBarProps {
  editor: Editor;
  onClose: () => void;
}

export default function FindBar({ editor, onClose }: FindBarProps) {
  const [searchTerm, setSearchTerm] = useState(() => {
    // Pre-fill with selected text
    const { from, to } = editor.state.selection;
    if (from !== to) {
      const selected = editor.state.doc.textBetween(from, to);
      if (selected && selected.length < 100 && !selected.includes("\n")) {
        return selected;
      }
    }
    return "";
  });
  const [replaceTerm, setReplaceTerm] = useState("");
  const [showReplace, setShowReplace] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [, rerender] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const storage = (editor.storage as any).searchAndReplace as SearchStorage;
  const resultCount = storage?.results?.length ?? 0;
  const currentIndex = storage?.currentIndex ?? 0;

  // Re-render on editor transactions to pick up result/index changes
  useEffect(() => {
    const onTransaction = () => rerender((n) => n + 1);
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
    };
  }, [editor]);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // Re-focus input on ⌘F when already open
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.metaKey && !e.shiftKey && !e.altKey && e.key === "f") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Sync search term to extension
  useEffect(() => {
    editor.commands.setSearchTerm(searchTerm);
  }, [searchTerm, editor]);

  // Sync case sensitivity to extension
  useEffect(() => {
    editor.commands.setCaseSensitive(caseSensitive);
  }, [caseSensitive, editor]);

  // Bring the active match into view whenever it changes. ProseMirror's own
  // scrollIntoView is skipped while focus is in this input (the DOM selection
  // isn't inside the editor), so we scroll the editor's container ourselves.
  const lastScrollKey = useRef("");
  useEffect(() => {
    const key = `${storage?.searchTerm ?? ""}|${caseSensitive}|${currentIndex}|${resultCount}`;
    if (resultCount === 0 || key === lastScrollKey.current) {
      lastScrollKey.current = key;
      return;
    }
    lastScrollKey.current = key;
    const raf = requestAnimationFrame(() => {
      const el = editor.view.dom.querySelector<HTMLElement>(".search-match-active");
      if (el) scrollElementIntoEditorView(el);
    });
    return () => cancelAnimationFrame(raf);
  });

  const handleClose = () => {
    // Leave the cursor on the current match (like a native find bar)
    const match = storage?.results?.[storage.currentIndex];
    editor.commands.clearSearch();
    onClose();
    if (match) {
      editor
        .chain()
        .focus(undefined, { scrollIntoView: false })
        .setTextSelection({ from: match.from, to: match.to })
        .scrollIntoView()
        .run();
    } else {
      editor.commands.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      // Don't let the global Esc handler hide the whole window
      e.stopPropagation();
      handleClose();
      return;
    }
    const isCmdG = e.metaKey && !e.altKey && e.key.toLowerCase() === "g";
    if (
      (e.key === "Enter" && !e.shiftKey) ||
      e.key === "ArrowDown" ||
      (isCmdG && !e.shiftKey)
    ) {
      e.preventDefault();
      editor.commands.goToNextMatch();
      return;
    }
    if (
      (e.key === "Enter" && e.shiftKey) ||
      e.key === "ArrowUp" ||
      (isCmdG && e.shiftKey)
    ) {
      e.preventDefault();
      editor.commands.goToPrevMatch();
    }
  };

  return (
    <div
      data-find-bar
      className="flex flex-col border-b border-white/8 bg-[#2C2C2E] px-3 py-1.5"
    >
      {/* Search row */}
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Find in note..."
          className="min-w-0 flex-1 bg-transparent text-sm text-[#E5E5E7] placeholder-[#E5E5E7]/30 outline-none"
        />
        {searchTerm && (
          <span className="whitespace-nowrap text-[10px] text-[#E5E5E7]/40">
            {resultCount > 0
              ? `${currentIndex + 1} of ${resultCount}`
              : "No results"}
          </span>
        )}
        <button
          onClick={() => editor.commands.goToPrevMatch()}
          disabled={resultCount === 0}
          className="rounded p-0.5 text-xs text-[#E5E5E7]/50 hover:bg-white/10 hover:text-[#E5E5E7] disabled:opacity-30"
          title="Previous (Shift+Enter / ↑)"
        >
          ▲
        </button>
        <button
          onClick={() => editor.commands.goToNextMatch()}
          disabled={resultCount === 0}
          className="rounded p-0.5 text-xs text-[#E5E5E7]/50 hover:bg-white/10 hover:text-[#E5E5E7] disabled:opacity-30"
          title="Next (Enter / ↓)"
        >
          ▼
        </button>
        <button
          onClick={() => setCaseSensitive(!caseSensitive)}
          className={`rounded px-1 py-0.5 text-[10px] font-semibold transition-colors ${
            caseSensitive
              ? "bg-white/15 text-[#E5E5E7]"
              : "text-[#E5E5E7]/30 hover:bg-white/5 hover:text-[#E5E5E7]/50"
          }`}
          title="Case sensitive"
        >
          Aa
        </button>
        <button
          onClick={() => setShowReplace(!showReplace)}
          className={`rounded px-1 py-0.5 text-[10px] transition-colors ${
            showReplace
              ? "bg-white/15 text-[#E5E5E7]"
              : "text-[#E5E5E7]/30 hover:bg-white/5 hover:text-[#E5E5E7]/50"
          }`}
          title="Toggle replace"
        >
          ⇄
        </button>
        <button
          onClick={handleClose}
          className="rounded p-0.5 text-xs text-[#E5E5E7]/30 hover:bg-white/10 hover:text-[#E5E5E7]"
          title="Close (Esc)"
        >
          ✕
        </button>
      </div>

      {/* Replace row */}
      {showReplace && (
        <div className="flex items-center gap-1.5 pt-1.5">
          <input
            type="text"
            value={replaceTerm}
            onChange={(e) => setReplaceTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                handleClose();
              }
            }}
            placeholder="Replace with..."
            className="min-w-0 flex-1 bg-transparent text-sm text-[#E5E5E7] placeholder-[#E5E5E7]/30 outline-none"
          />
          <button
            onClick={() => editor.commands.replaceCurrent(replaceTerm)}
            disabled={resultCount === 0}
            className="rounded px-2 py-0.5 text-[11px] text-[#E5E5E7]/60 hover:bg-white/10 hover:text-[#E5E5E7] disabled:opacity-30"
          >
            Replace
          </button>
          <button
            onClick={() => editor.commands.replaceAll(replaceTerm)}
            disabled={resultCount === 0}
            className="rounded px-2 py-0.5 text-[11px] text-[#E5E5E7]/60 hover:bg-white/10 hover:text-[#E5E5E7] disabled:opacity-30"
          >
            All
          </button>
        </div>
      )}
    </div>
  );
}

/** Scroll the nearest scrollable ancestor so `el` sits in the middle of it. */
function scrollElementIntoEditorView(el: HTMLElement) {
  let container: HTMLElement | null = el.parentElement;
  while (container) {
    const { overflowY } = getComputedStyle(container);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      container.scrollHeight > container.clientHeight
    ) {
      break;
    }
    container = container.parentElement;
  }
  if (!container) return;

  const elRect = el.getBoundingClientRect();
  const boxRect = container.getBoundingClientRect();
  const margin = 24;
  if (elRect.top >= boxRect.top + margin && elRect.bottom <= boxRect.bottom - margin) {
    return; // already comfortably visible
  }
  const target =
    container.scrollTop +
    (elRect.top - boxRect.top) -
    container.clientHeight / 2 +
    elRect.height / 2;
  container.scrollTop = Math.max(0, target);
}
