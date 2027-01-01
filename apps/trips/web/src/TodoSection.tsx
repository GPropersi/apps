import type { Item, Todo } from "./api";
import { shortLabel } from "./dates";
import { assigneeLine, doneLine, doneTodos, isOverdue, openTodos, planTitle } from "./todoList";

// What the to-do rows need: `onTick` is absent when the role cannot tick.
export type TodoUi = {
  today: string;
  items: Item[];
  canEdit: boolean;
  disabled: boolean;
  onTick: ((id: number, want: boolean, box: HTMLInputElement) => void) | undefined;
  isBusy: (id: number) => boolean;
  // Both are absent when the role cannot edit plans (a viewer sees neither control).
  onAdd: (() => void) | undefined;
  onEdit: ((todo: Todo) => void) | undefined;
};

function TodoRow({ todo, ui }: { todo: Todo; ui: TodoUi }) {
  const plan = planTitle(todo, ui.items);
  const overdue = isOverdue(todo, ui.today);
  const busy = ui.isBusy(todo.id);
  return (
    <li>
      <label className="todobox">
        <input
          type="checkbox"
          checked={todo.done}
          aria-label={`Done: ${todo.title}`}
          aria-disabled={busy || ui.disabled ? "true" : undefined}
          disabled={ui.onTick === undefined}
          data-todo={todo.id}
          onChange={(e) => ui.onTick?.(todo.id, !todo.done, e.currentTarget)}
        />
      </label>
      <div className="todobody">
        <div className="t">{todo.title}</div>
        <p className="meta">
          {todo.done ? (
            <span>{doneLine(todo)}</span>
          ) : overdue ? (
            <span>
              <b className="overdue">Overdue</b> since {shortLabel(todo.end_date)}
            </span>
          ) : (
            <span>by {shortLabel(todo.end_date)}</span>
          )}
          {!todo.done && <span>{assigneeLine(todo)}</span>}
          {plan !== null && <span>with {plan}</span>}
        </p>
      </div>
      {ui.onEdit !== undefined && (
        <button
          className="secondary todoedit"
          type="button"
          aria-label={`Edit to-do ${todo.title}`}
          aria-disabled={ui.disabled ? "true" : undefined}
          data-edit-todo={todo.id}
          onClick={() => ui.onEdit?.(todo)}
        >
          Edit
        </button>
      )}
    </li>
  );
}

function hint(open: number, done: number, canEdit: boolean): string {
  if (open > 0) {
    return "";
  }
  if (done > 0) {
    return "Everything is done.";
  }
  return canEdit ? "Nothing to do yet. Add things to book or buy before the trip." : "Nothing to do yet.";
}

// The trip's to-dos after the Anytime ideas: open ones (overdue first) and a closed "Done (N)" fold.
export function TodoSection({
  todos,
  ui,
  doneOpen,
  onDoneToggle,
}: {
  todos: Todo[];
  ui: TodoUi;
  doneOpen: boolean;
  onDoneToggle: (open: boolean) => void;
}) {
  const open = openTodos(todos, ui.today);
  const done = doneTodos(todos);
  const text = hint(open.length, done.length, ui.canEdit);
  return (
    <section className="todos" aria-labelledby="todos-heading">
      <div className="todoshead">
        <h3 id="todos-heading" tabIndex={-1} data-todos-heading>
          To-dos
        </h3>
        {ui.onAdd !== undefined && (
          <button
            className="secondary todoadd"
            type="button"
            aria-disabled={ui.disabled ? "true" : undefined}
            data-add-todo
            onClick={() => ui.onAdd?.()}
          >
            + Add to-do
          </button>
        )}
      </div>
      {open.length > 0 ? (
        <ul className="todolist" role="list" data-open-list>
          {open.map((t) => (
            <TodoRow key={t.id} todo={t} ui={ui} />
          ))}
        </ul>
      ) : (
        <p className="hint">{text}</p>
      )}
      {done.length > 0 && (
        <details className="donebox" open={doneOpen} onToggle={(e) => onDoneToggle(e.currentTarget.open)}>
          <summary data-done-summary>Done ({done.length})</summary>
          <ul className="todolist donelist" role="list">
            {done.map((t) => (
              <TodoRow key={t.id} todo={t} ui={ui} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
