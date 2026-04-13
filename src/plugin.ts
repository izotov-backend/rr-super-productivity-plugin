import type {
  FinishDayPayload,
  Hooks,
  Project,
  Tag,
  Task,
  TaskCompletePayload,
} from '@super-productivity/plugin-api';

declare const PluginAPI: import('@super-productivity/plugin-api').PluginAPI;

const TIMESHEET_ENTRIES_URL = 'https://timesheet.redrocket.software/api/entries';

/**
 * Jira browse base for this deployment; issue URLs are built in-plugin (not from the host app).
 * Change here if the Cloud site moves; keys append as `/browse/<KEY>`.
 */
const JIRA_BROWSE_BASE_URL = 'https://redrocketjira.atlassian.net';

/** Present on app tasks linked to Jira/GitHub/etc.; not declared on plugin-api `Task` but passed through at runtime. */
type TaskWithIssueTime = Task & {
  issueTimeTracked?: Record<string, number> | null;
};

/**
 * Milliseconds for `ymd` from local worklog (`timeSpentOnDay`) and/or issue-provider day map (`issueTimeTracked`).
 * Jira/GitHub flows sometimes populate only one of these for a given day.
 */
function getTrackedMsForDay(task: Task, ymd: string): number {
  const map = task.timeSpentOnDay;
  const fromLog =
    map &&
    typeof map === 'object' &&
    typeof map[ymd] === 'number' &&
    !Number.isNaN(map[ymd])
      ? map[ymd]
      : 0;
  const issueMap = (task as TaskWithIssueTime).issueTimeTracked;
  const fromIssue =
    issueMap &&
    typeof issueMap === 'object' &&
    typeof issueMap[ymd] === 'number' &&
    !Number.isNaN(issueMap[ymd])
      ? issueMap[ymd]
      : 0;
  return Math.max(fromLog, fromIssue);
}

/**
 * Converts tracked duration to hours, rounded to the nearest 0.25h (API requirement).
 * Returns null if the result is below 0.25h (nothing to submit).
 */
export function msToApiHours(ms: number): number | null {
  if (ms <= 0) {
    return null;
  }
  const hours = ms / 3_600_000;
  const quarterSteps = Math.round(hours * 4) / 4;
  if (quarterSteps < 0.25) {
    return null;
  }
  return Math.min(24, quarterSteps);
}

/**
 * Prefer `[CODE] Project title` — the bracketed segment is the project code.
 * Otherwise uses the full trimmed title (first 64 chars) so unbracketed names still work.
 */
export function extractProjectCode(projectTitle: string): string {
  const t = projectTitle.trim();
  const bracket = t.match(/^\[([^\]]+)]/);
  if (bracket) {
    return bracket[1].trim().slice(0, 64) || 'UNKNOWN';
  }
  return (t || 'UNKNOWN').slice(0, 64);
}

export function truncateUtf16(str: string, maxChars: number): string {
  if (str.length <= maxChars) {
    return str;
  }
  return str.slice(0, maxChars);
}

const MAX_TIMESHEET_DESCRIPTION_CHARS = 1024;

/**
 * Red Rocket `description` field: title plus task notes (Super Productivity stores the
 * task description body as `notes`, not `description`).
 */
function buildTimesheetEntryDescription(task: Task): string {
  const title = (task.title || '(no title)').trim() || '(no title)';
  const notesRaw = typeof task.notes === 'string' ? task.notes : '';
  const notes = notesRaw.replace(/\r\n/g, '\n').trim();
  const combined = notes.length > 0 ? `${title}\n\n${notes}` : title;
  return truncateUtf16(combined, MAX_TIMESHEET_DESCRIPTION_CHARS);
}

const MAX_LINK_URL_CHARS = 512;

/** Same pattern as notes scan; may match markdown noise or false positives in titles — last-resort only. */
const URL_IN_TEXT = /https?:\/\/[^\s)\]}\u2019'"<>]+/i;

function firstUrlInText(text: string): string | null {
  const m = text.match(URL_IN_TEXT);
  return m ? truncateUtf16(m[0], MAX_LINK_URL_CHARS) : null;
}

/** User-added LINK attachments only (explicit intent). */
function linkFromLinkAttachmentsOnly(task: Task): string | null {
  const attachments = task.attachments;
  if (!Array.isArray(attachments)) {
    return null;
  }
  for (const a of attachments) {
    if (
      a &&
      typeof a === 'object' &&
      (a as { type?: string }).type === 'LINK' &&
      typeof (a as { path?: string }).path === 'string'
    ) {
      const path = (a as { path: string }).path.trim();
      if (/^https?:\/\//i.test(path)) {
        return truncateUtf16(path, MAX_LINK_URL_CHARS);
      }
    }
  }
  return null;
}

function linkFromNotesUrl(task: Task): string | null {
  const notes = task.notes;
  if (typeof notes !== 'string') {
    return null;
  }
  return firstUrlInText(notes);
}

/** Pasted `http(s)` URL in task title (non-Jira or when Jira browse URL not used). */
function linkFromTitleUrl(task: Task): string | null {
  return firstUrlInText(typeof task.title === 'string' ? task.title : '');
}

/**
 * First few lines of the same text we send as `description` (title + notes).
 * Catches URLs on an early line without scanning an unbounded body (trade-off vs missing deep URLs).
 */
function linkFromTimesheetDescriptionHeadLines(task: Task): string | null {
  const desc = buildTimesheetEntryDescription(task);
  const lines = desc.split(/\r?\n/).slice(0, 6);
  for (const line of lines) {
    const u = firstUrlInText(line.trim());
    if (u) {
      return u;
    }
  }
  return null;
}

function isJiraIssueTask(task: Task): boolean {
  return task.issueType != null && String(task.issueType).trim().toUpperCase() === 'JIRA';
}

function extractJiraIssueKeyFromIssueId(task: Task): string | null {
  if (task.issueId == null) {
    return null;
  }
  const k = String(task.issueId).trim();
  return k.length > 0 ? k : null;
}

/**
 * Last resort when `issueId` is missing: Jira-style key at title start or after a word boundary.
 * Can misfire on non-Jira text that looks like `PROJ-123`.
 */
function parseJiraKeyFromTitle(title: string): string | null {
  const t = title.trim();
  if (!t) {
    return null;
  }
  const start = t.match(/^([A-Z][A-Z0-9]+-\d+)\b/);
  if (start) {
    return start[1];
  }
  const anywhere = t.match(/\b([A-Z][A-Z0-9]+-\d+)\b/);
  return anywhere ? anywhere[1] : null;
}

function buildJiraBrowseUrlForKey(issueKey: string): string | null {
  const key = issueKey.trim();
  if (!key) {
    return null;
  }
  const base = JIRA_BROWSE_BASE_URL.trim().replace(/\/+$/, '');
  return `${base}/browse/${encodeURIComponent(key)}`;
}

/**
 * Jira browse URL for this deployment, walking parents so subtasks can inherit a parent's Jira key.
 */
function resolveJiraBrowseLinkWithParentWalk(
  task: Task,
  tasksById?: Map<string, Task>,
): string | null {
  let current: Task | undefined = task;
  for (let depth = 0; depth < 8 && current; depth++) {
    if (isJiraIssueTask(current)) {
      const key =
        extractJiraIssueKeyFromIssueId(current) ??
        parseJiraKeyFromTitle(current.title || '');
      const url = key ? buildJiraBrowseUrlForKey(key) : null;
      if (url) {
        return truncateUtf16(url, MAX_LINK_URL_CHARS);
      }
    }
    const parentId = current.parentId;
    if (typeof parentId !== 'string' || !parentId || !tasksById) {
      break;
    }
    current = tasksById.get(parentId);
  }
  return null;
}

/**
 * 1. Jira (`issueType` JIRA): fixed `{JIRA_BROWSE_BASE_URL}/browse/{key}`; key from `issueId` or title regex; parent walk.
 * 2. LINK attachments (`path` http(s)).
 * 3. First http(s) URL in notes → title → first lines of timesheet description.
 * GitHub-specific URL building is out of scope for this plugin.
 */
function resolveTaskLinkForApi(task: Task, tasksById?: Map<string, Task>): string | null {
  const jiraLink = resolveJiraBrowseLinkWithParentWalk(task, tasksById);
  if (jiraLink) {
    return jiraLink;
  }

  const fromAttach = linkFromLinkAttachmentsOnly(task);
  if (fromAttach) {
    return fromAttach;
  }

  const fromNotes = linkFromNotesUrl(task);
  if (fromNotes) {
    return fromNotes;
  }

  const fromTitle = linkFromTitleUrl(task);
  if (fromTitle) {
    return fromTitle;
  }

  return linkFromTimesheetDescriptionHeadLines(task);
}

function mergeTasksToMap(active: Task[], archived: Task[]): Map<string, Task> {
  const m = new Map<string, Task>();
  for (const t of archived) {
    m.set(t.id, t);
  }
  for (const t of active) {
    m.set(t.id, t);
  }
  return m;
}

function localDateYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface RedRocketPluginCfg {
  apiKey?: string;
  email?: string;
  defaultActivityType?: string;
}

interface PersistShape {
  /** `${yyyy-MM-dd}:${taskId}` keys successfully posted */
  sent?: Record<string, true>;
  apiKey?: string;
  email?: string;
  defaultActivityType?: string;
}

/** v1 = sent map only; v2 adds optional credentials (for uploaded plugins where JSON-schema config is unavailable). */
const PERSIST_VERSION = 2 as const;
const MAX_SENT_KEYS = 400;

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadPersist(): Promise<PersistShape> {
  try {
    const raw = await PluginAPI.loadSyncedData();
    if (!raw) {
      return { sent: {} };
    }
    const parsed = JSON.parse(raw) as {
      v?: number;
      sent?: Record<string, true>;
      apiKey?: string;
      email?: string;
      defaultActivityType?: string;
    };
    const v = parsed.v;
    if ((v !== 1 && v !== 2) || !parsed.sent || typeof parsed.sent !== 'object') {
      return { sent: {} };
    }
    const out: PersistShape = { sent: { ...parsed.sent } };
    if (typeof parsed.apiKey === 'string') {
      out.apiKey = parsed.apiKey;
    }
    if (typeof parsed.email === 'string') {
      out.email = parsed.email;
    }
    if (typeof parsed.defaultActivityType === 'string') {
      out.defaultActivityType = parsed.defaultActivityType;
    }
    return out;
  } catch {
    return { sent: {} };
  }
}

async function savePersist(shape: PersistShape): Promise<void> {
  const sent = { ...(shape.sent ?? {}) };
  const keys = Object.keys(sent);
  if (keys.length > MAX_SENT_KEYS) {
    keys.sort();
    for (let i = 0; i < keys.length - MAX_SENT_KEYS; i++) {
      delete sent[keys[i]];
    }
  }
  const payload: Record<string, unknown> = { v: PERSIST_VERSION, sent };
  if (shape.apiKey !== undefined) {
    payload.apiKey = shape.apiKey;
  }
  if (shape.email !== undefined) {
    payload.email = shape.email;
  }
  if (shape.defaultActivityType !== undefined) {
    payload.defaultActivityType = shape.defaultActivityType;
  }
  await PluginAPI.persistDataSynced(JSON.stringify(payload));
}

function syncKey(ymd: string, taskId: string): string {
  return `${ymd}:${taskId}`;
}

async function getSettings(): Promise<RedRocketPluginCfg | null> {
  const persist = await loadPersist();
  let apiKey = persist.apiKey?.trim();
  let email = persist.email?.trim();
  let defaultActivityType = persist.defaultActivityType;

  if (!apiKey || !email) {
    const cfg = await PluginAPI.getConfig<RedRocketPluginCfg>();
    if (cfg?.apiKey?.trim() && cfg?.email?.trim()) {
      apiKey = cfg.apiKey.trim();
      email = cfg.email.trim();
      defaultActivityType = cfg.defaultActivityType ?? defaultActivityType;
    }
  }

  if (!apiKey || !email) {
    return null;
  }
  return {
    apiKey,
    email,
    defaultActivityType: (defaultActivityType ?? 'Development').trim() || 'Development',
  };
}

async function openRedRocketSettingsDialog(): Promise<void> {
  const persist = await loadPersist();
  const legacy = await PluginAPI.getConfig<RedRocketPluginCfg>();
  const apiKey = persist.apiKey?.trim() ?? legacy?.apiKey?.trim() ?? '';
  const email = persist.email?.trim() ?? legacy?.email?.trim() ?? '';
  const defaultActivityType =
    (
      persist.defaultActivityType ??
      legacy?.defaultActivityType ??
      'Development'
    ).trim() || 'Development';

  const htmlContent = `<div style="padding:4px 0">
<p style="margin:0 0 12px;font-size:13px;opacity:0.85">
Credentials for <a href="https://timesheet.redrocket.software" target="_blank" rel="noopener noreferrer">Red Rocket Timesheet</a>.
Use the gear on this card if the JSON-schema dialog is not available (e.g. uploaded plugins on older app versions).
</p>
<div style="margin-bottom:12px">
<label for="rr-cfg-api-key" style="display:block;margin-bottom:4px;font-size:12px;opacity:0.7">API key</label>
<input id="rr-cfg-api-key" type="password" autocomplete="off" style="width:100%;box-sizing:border-box" value="${escapeHtmlAttr(apiKey)}" />
</div>
<div style="margin-bottom:12px">
<label for="rr-cfg-email" style="display:block;margin-bottom:4px;font-size:12px;opacity:0.7">Email</label>
<input id="rr-cfg-email" type="email" autocomplete="email" style="width:100%;box-sizing:border-box" value="${escapeHtmlAttr(email)}" />
</div>
<div style="margin-bottom:4px">
<label for="rr-cfg-activity" style="display:block;margin-bottom:4px;font-size:12px;opacity:0.7">Default activity type</label>
<input id="rr-cfg-activity" type="text" style="width:100%;box-sizing:border-box" value="${escapeHtmlAttr(defaultActivityType)}" />
</div>
</div>`;

  await PluginAPI.openDialog({
    title: 'Red Rocket Timesheet',
    htmlContent,
    buttons: [
      { label: 'Cancel', onClick: () => undefined },
      {
        label: 'Save',
        color: 'primary',
        raised: true,
        icon: 'save',
        onClick: async () => {
          const apiEl = document.getElementById(
            'rr-cfg-api-key',
          ) as HTMLInputElement | null;
          const emailEl = document.getElementById(
            'rr-cfg-email',
          ) as HTMLInputElement | null;
          const actEl = document.getElementById(
            'rr-cfg-activity',
          ) as HTMLInputElement | null;
          const nextKey = apiEl?.value?.trim() ?? '';
          const nextEmail = emailEl?.value?.trim() ?? '';
          const nextAct = (actEl?.value ?? 'Development').trim() || 'Development';
          if (!nextKey || !nextEmail) {
            PluginAPI.showSnack({
              msg: 'API key and email are required.',
              type: 'ERROR',
            });
            return;
          }
          const latest = await loadPersist();
          await savePersist({
            sent: latest.sent ?? {},
            apiKey: nextKey,
            email: nextEmail,
            defaultActivityType: nextAct,
          });
          PluginAPI.showSnack({ msg: 'Red Rocket settings saved.', type: 'SUCCESS' });
        },
      },
    ],
  });
}

function projectByIdMap(projects: Project[]): Map<string, Project> {
  const m = new Map<string, Project>();
  for (const p of projects) {
    m.set(p.id, p);
  }
  return m;
}

/** One `getAllTags()` per hook run; used to resolve `activityType` from `task.tagIds[0]`. */
async function loadTagByIdMap(): Promise<Map<string, Tag>> {
  const out = new Map<string, Tag>();
  if (typeof PluginAPI.getAllTags !== 'function') {
    return out;
  }
  try {
    const tags = await PluginAPI.getAllTags();
    if (!Array.isArray(tags)) {
      return out;
    }
    for (const t of tags) {
      if (t && typeof t === 'object' && typeof t.id === 'string') {
        out.set(t.id, t as Tag);
      }
    }
  } catch {
    // fall back to defaultActivityType for all tasks
  }
  return out;
}

/**
 * First tag in `task.tagIds` wins; title becomes `activityType` when lookup succeeds.
 * Otherwise `settings.defaultActivityType`, then `"Development"`.
 */
const EMPTY_TAG_BY_ID = new Map<string, Tag>();

function resolveActivityType(
  task: Task,
  settings: RedRocketPluginCfg,
  tagById: Map<string, Tag>,
): string {
  const fallback =
    (settings.defaultActivityType || 'Development').trim() || 'Development';
  const ids = task.tagIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    return fallback;
  }
  const firstId = typeof ids[0] === 'string' ? ids[0].trim() : '';
  if (!firstId) {
    return fallback;
  }
  const tag = tagById.get(firstId);
  if (!tag) {
    return fallback;
  }
  const title = typeof tag.title === 'string' ? tag.title.trim() : '';
  return title.length > 0 ? title : fallback;
}

interface TimesheetEntryBody {
  email: string;
  date: string;
  projectCode: string;
  activityType: string;
  hours: number;
  description: string;
  link: string | null;
  isOvertime: boolean;
}

async function postTimesheetEntry(
  apiKey: string,
  body: TimesheetEntryBody,
): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await fetch(TIMESHEET_ENTRIES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': apiKey,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

type SyncOutcome = 'skipped' | 'posted' | 'failed';

async function syncTaskIfNeeded(
  task: Task,
  ymd: string,
  projects: Map<string, Project>,
  settings: RedRocketPluginCfg,
  persist: PersistShape,
  context: string,
  options?: { silentSnack?: boolean },
  tasksById?: Map<string, Task>,
  tagById?: Map<string, Tag>,
): Promise<SyncOutcome> {
  const key = syncKey(ymd, task.id);
  if (persist.sent?.[key]) {
    return 'skipped';
  }

  const ms = getTrackedMsForDay(task, ymd);
  const hours = msToApiHours(ms);
  if (hours === null) {
    if (context === 'taskComplete') {
      PluginAPI.log.info(
        `[redrocket-timesheet-sync] skip taskComplete: no entry for ${ymd} (need ≥15 minutes tracked today; ` +
          `uses timeSpentOnDay and Jira/GitHub issueTimeTracked). task="${truncateUtf16(task.title || '', 48)}" id=${task.id}`,
      );
    }
    return 'skipped';
  }

  const project = task.projectId ? projects.get(task.projectId) : undefined;
  const projectCode = project ? extractProjectCode(project.title) : 'NO_PROJECT';

  const body: TimesheetEntryBody = {
    email: settings.email!,
    date: ymd,
    projectCode,
    activityType: resolveActivityType(task, settings, tagById ?? EMPTY_TAG_BY_ID),
    hours,
    description: buildTimesheetEntryDescription(task),
    link: resolveTaskLinkForApi(task, tasksById),
    isOvertime: false,
  };

  const result = await postTimesheetEntry(settings.apiKey!, body);
  if (!result.ok) {
    PluginAPI.log.warn(
      `[redrocket-timesheet-sync] ${context} POST failed`,
      result.status,
      result.text,
    );
    if (!options?.silentSnack) {
      PluginAPI.showSnack({
        msg: `Timesheet sync failed (${result.status}). Check plugin logs.`,
        type: 'ERROR',
      });
    }
    return 'failed';
  }

  if (!persist.sent) {
    persist.sent = {};
  }
  persist.sent[key] = true;
  await savePersist(persist);

  if (!options?.silentSnack) {
    PluginAPI.showSnack({
      msg: `Timesheet: logged ${hours}h — ${truncateUtf16(task.title, 48)}`,
      type: 'SUCCESS',
    });
  }
  return 'posted';
}

async function onTaskComplete(payload: TaskCompletePayload): Promise<void> {
  const settings = await getSettings();
  if (!settings) {
    return;
  }

  const task = payload.task;
  const ymd = localDateYmd(new Date());
  const projects = projectByIdMap(await PluginAPI.getAllProjects());
  const persist = await loadPersist();
  const tasksById = mergeTasksToMap(
    await PluginAPI.getTasks(),
    await PluginAPI.getArchivedTasks(),
  );
  const tagById = await loadTagByIdMap();

  await syncTaskIfNeeded(
    task,
    ymd,
    projects,
    settings,
    persist,
    'taskComplete',
    undefined,
    tasksById,
    tagById,
  );
}

async function onFinishDay(payload: FinishDayPayload | undefined): Promise<void> {
  const settings = await getSettings();
  if (!settings) {
    return;
  }

  const ymd =
    payload &&
    typeof payload.date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(payload.date)
      ? payload.date
      : localDateYmd(new Date());

  const projects = projectByIdMap(await PluginAPI.getAllProjects());
  const persist = await loadPersist();

  const active = await PluginAPI.getTasks();
  const archived = await PluginAPI.getArchivedTasks();
  const seen = new Set<string>();

  const list: Task[] = [];
  for (const t of active) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      list.push(t);
    }
  }
  for (const t of archived) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      list.push(t);
    }
  }

  const tasksById = new Map<string, Task>();
  for (const t of list) {
    tasksById.set(t.id, t);
  }

  const tagById = await loadTagByIdMap();

  let posted = 0;
  let failed = 0;

  for (const task of list) {
    const outcome = await syncTaskIfNeeded(
      task,
      ymd,
      projects,
      settings,
      persist,
      'finishDay',
      {
        silentSnack: true,
      },
      tasksById,
      tagById,
    );
    if (outcome === 'posted') {
      posted++;
    } else if (outcome === 'failed') {
      failed++;
    }
  }

  if (failed > 0) {
    PluginAPI.showSnack({
      msg: `Timesheet: ${failed} entr${failed === 1 ? 'y' : 'ies'} failed (${posted} ok). See logs.`,
      type: 'ERROR',
    });
  } else if (posted > 0) {
    PluginAPI.showSnack({
      msg: `Timesheet: submitted ${posted} entr${posted === 1 ? 'y' : 'ies'} for ${ymd}.`,
      type: 'SUCCESS',
    });
  }
}

PluginAPI.registerHook('taskComplete' as Hooks, (p) => {
  void onTaskComplete(p as TaskCompletePayload);
});

PluginAPI.registerHook('finishDay' as Hooks, (p) => {
  void onFinishDay(p as FinishDayPayload | undefined);
});

/** v17.x may not expose registerConfigHandler on PluginAPI; use menu entry then. */
function registerRedRocketSettingsUi(): void {
  const open = (): void => {
    void openRedRocketSettingsDialog();
  };

  const withOptionalCfg = PluginAPI as unknown as {
    registerConfigHandler?: (handler: () => void) => void;
  };
  if (typeof withOptionalCfg.registerConfigHandler === 'function') {
    withOptionalCfg.registerConfigHandler(open);
    return;
  }

  PluginAPI.registerMenuEntry({
    label: 'Red Rocket Timesheet settings',
    icon: 'settings',
    onClick: open,
  });
  PluginAPI.log.info(
    '[redrocket-timesheet-sync] Settings: use app menu entry (this app version has no plugin-card gear API).',
  );
}

registerRedRocketSettingsUi();

PluginAPI.log.info('[redrocket-timesheet-sync] loaded');
