import { useEffect, useRef, useState } from 'react';
import { Badge } from '@sindustries/ui/react';
import { PRIORITIES } from '../utils/constants.js';
import { StackedAvatarGroup } from './StackedAvatarGroup.jsx';

function priorityVariant(priority) {
  return PRIORITIES.includes(priority) ? priority : 'neutral';
}

function taskCardDate(task) {
  const raw = task.dueAt ?? task.statusChangedAt;
  return raw ? String(raw).slice(0, 10) : '';
}

function taskCardTags(task) {
  if (!Array.isArray(task.tags)) return [];
  return task.tags
    .map((tag) => (typeof tag === 'string' ? tag : tag?.name ?? ''))
    .filter(Boolean);
}

/**
 * Read-only task card body used in list/board views and the editor preview strip.
 */
export function TaskCardSummary({ task, hasDraft, onTitleClick, showCopyId = true }) {
  const date = taskCardDate(task);
  const tags = taskCardTags(task);
  const TitleTag = onTitleClick ? 'button' : 'div';
  const [didCopy, setDidCopy] = useState(false);
  const copyTimeoutRef = useRef(null);

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) window.clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  async function copyTaskId(event) {
    event.stopPropagation();
    const id = String(task.id ?? '');
    if (!id || !navigator.clipboard?.writeText) return;

    await navigator.clipboard.writeText(id);
    setDidCopy(true);
    if (copyTimeoutRef.current) window.clearTimeout(copyTimeoutRef.current);
    copyTimeoutRef.current = window.setTimeout(() => setDidCopy(false), 1500);
  }

  return (
    <>
      <TitleTag
        type={onTitleClick ? 'button' : undefined}
        className="task-card-title"
        onClick={onTitleClick}
      >
        {task.title}
      </TitleTag>
      <div className="task-card-footer">
        <div className="task-card-footer-tags" data-testid="card-footer-tags">
          <Badge variant={priorityVariant(task.priority)} tone="pulse">
            <span className="task-card-badge-label">{task.priority}</span>
          </Badge>
          {tags.map((tag) => (
            <Badge key={tag} variant="tag" tone="pulse" title={tag}>
              <span className="task-card-badge-label">{tag}</span>
            </Badge>
          ))}
          {hasDraft ? (
            <Badge variant="draft" tone="pulse">
              <span className="task-card-badge-label">Unsaved</span>
            </Badge>
          ) : null}
        </div>
        <div className="task-card-footer-meta" data-testid="card-footer-meta">
          <StackedAvatarGroup task={task} />
          {date ? <time className="task-card-date" dateTime={date}>{date}</time> : null}
          {showCopyId && task.id ? (
            <button
              type="button"
              className="task-id-copy-btn"
              aria-label={`Copy task ID ${task.id}`}
              title={didCopy ? 'Copied' : 'Copy task ID'}
              onClick={(event) => void copyTaskId(event)}
            >
              {didCopy ? 'Copied' : 'ID'}
            </button>
          ) : null}
        </div>
      </div>
    </>
  );
}
