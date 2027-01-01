import type { Todo } from "./api";
import { shortLabel } from "./dates";
import { doneTodos, isOverdue, openTodos } from "./todoList";

// The Still to book strip shows this many open to-dos, then an "and N more" button.
export const STRIP_LIMIT = 5;
// A plan card shows this many to-do lines, then an "and N more to-dos" button.
export const CARD_LIMIT = 3;

// What the strip and the card lines need. They only jump: ticking happens in the list.
export type TodoJump = {
  today: string;
  // Open to-dos in list order, then done ones in Done-list order.
  open: Todo[];
  done: Todo[];
  disabled: boolean;
  onJump: (todoId: number) => void;
  onMore: () => void;
};

export function todoJump(todos: Todo[], today: string, disabled: boolean, onJump: (todoId: number) => void, onMore: () => void): TodoJump {
  // While the page is down a button is aria-disabled and must not act.
  return {
    today,
    open: openTodos(todos, today),
    done: doneTodos(todos),
    disabled,
    onJump: (id) => (disabled ? undefined : onJump(id)),
    onMore: () => (disabled ? undefined : onMore()),
  };
}

function whenText(t: Todo, today: string): { overdue: boolean; text: string } {
  const overdue = isOverdue(t, today);
  return { overdue, text: overdue ? "Overdue" : `by ${shortLabel(t.end_date)}` };
}

// A "Still to book" strip of the open to-dos (overdue first); not drawn when nothing is open.
export function StillToBook({ jump }: { jump: TodoJump }) {
  const { open, today } = jump;
  if (open.length === 0) {
    return null;
  }
  const shown = open.slice(0, STRIP_LIMIT);
  const more = open.length - shown.length;
  return (
    <section className="tobook" aria-labelledby="tobook-heading">
      <h3 id="tobook-heading">Still to book</h3>
      <ul className="booklist" role="list">
        {shown.map((t) => {
          const w = whenText(t, today);
          return (
            <li key={t.id}>
              <button
                type="button"
                aria-disabled={jump.disabled ? "true" : undefined}
                data-book-todo={t.id}
                onClick={() => jump.onJump(t.id)}
              >
                {t.title} <span className="when">· </span>
                <span className={w.overdue ? "overdue" : "when"}>{w.text}</span>
              </button>
            </li>
          );
        })}
        {more > 0 && (
          <li>
            <button type="button" aria-disabled={jump.disabled ? "true" : undefined} data-book-more onClick={() => jump.onMore()}>
              and {more} more
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

// One plan card's to-do lines: open to-dos, then done ones; up to 3, then an "and N more to-dos" button. Nothing when
// the plan has none.
export function CardTodoLines({ itemId, jump }: { itemId: number; jump: TodoJump }) {
  const mine = [...jump.open, ...jump.done].filter((t) => t.item_id === itemId);
  if (mine.length === 0) {
    return null;
  }
  const shown = mine.slice(0, CARD_LIMIT);
  const more = mine.length - shown.length;
  return (
    <div className="todolines">
      {shown.map((t) => {
        const w = whenText(t, jump.today);
        return (
          <button
            key={t.id}
            className={t.done ? "todoline isdone" : "todoline"}
            type="button"
            aria-disabled={jump.disabled ? "true" : undefined}
            data-card-todo={t.id}
            onClick={() => jump.onJump(t.id)}
          >
            {t.done ? (
              <>
                <b>To-do done:</b> {t.title}
              </>
            ) : (
              <>
                <b>To-do:</b> {t.title} <span className={w.overdue ? "overdue" : "when"}>· {w.text}</span>
              </>
            )}
          </button>
        );
      })}
      {more > 0 && (
        <button className="todoline todomore" type="button" aria-disabled={jump.disabled ? "true" : undefined} data-card-more onClick={() => jump.onMore()}>
          and {more} more to-dos
        </button>
      )}
    </div>
  );
}
