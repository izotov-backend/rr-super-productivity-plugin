'use strict';
(() => {
  // src/plugin.ts
  var TIMESHEET_ENTRIES_URL = 'https://timesheet.redrocket.software/api/entries';
  var JIRA_BROWSE_BASE_URL = 'https://redrocketjira.atlassian.net';
  function getTrackedMsForDay(task, ymd) {
    const map = task.timeSpentOnDay;
    const fromLog =
      map &&
      typeof map === 'object' &&
      typeof map[ymd] === 'number' &&
      !Number.isNaN(map[ymd])
        ? map[ymd]
        : 0;
    const issueMap = task.issueTimeTracked;
    const fromIssue =
      issueMap &&
      typeof issueMap === 'object' &&
      typeof issueMap[ymd] === 'number' &&
      !Number.isNaN(issueMap[ymd])
        ? issueMap[ymd]
        : 0;
    return Math.max(fromLog, fromIssue);
  }
  function msToApiHours(ms) {
    if (ms <= 0) {
      return null;
    }
    const hours = ms / 36e5;
    const quarterSteps = Math.round(hours * 4) / 4;
    if (quarterSteps < 0.25) {
      return null;
    }
    return Math.min(24, quarterSteps);
  }
  function extractProjectCode(projectTitle) {
    const t = projectTitle.trim();
    const bracket = t.match(/^\[([^\]]+)]/);
    if (bracket) {
      return bracket[1].trim().slice(0, 64) || 'UNKNOWN';
    }
    return (t || 'UNKNOWN').slice(0, 64);
  }
  function truncateUtf16(str, maxChars) {
    if (str.length <= maxChars) {
      return str;
    }
    return str.slice(0, maxChars);
  }
  var MAX_TIMESHEET_DESCRIPTION_CHARS = 1024;
  function buildTimesheetEntryDescription(task) {
    const title = (task.title || '(no title)').trim() || '(no title)';
    const notesRaw = typeof task.notes === 'string' ? task.notes : '';
    const notes = notesRaw.replace(/\r\n/g, '\n').trim();
    const combined =
      notes.length > 0
        ? `${title}

${notes}`
        : title;
    return truncateUtf16(combined, MAX_TIMESHEET_DESCRIPTION_CHARS);
  }
  var MAX_LINK_URL_CHARS = 512;
  var URL_IN_TEXT = /https?:\/\/[^\s)\]}\u2019'"<>]+/i;
  function firstUrlInText(text) {
    const m = text.match(URL_IN_TEXT);
    return m ? truncateUtf16(m[0], MAX_LINK_URL_CHARS) : null;
  }
  function linkFromLinkAttachmentsOnly(task) {
    const attachments = task.attachments;
    if (!Array.isArray(attachments)) {
      return null;
    }
    for (const a of attachments) {
      if (a && typeof a === 'object' && a.type === 'LINK' && typeof a.path === 'string') {
        const path = a.path.trim();
        if (/^https?:\/\//i.test(path)) {
          return truncateUtf16(path, MAX_LINK_URL_CHARS);
        }
      }
    }
    return null;
  }
  function linkFromNotesUrl(task) {
    const notes = task.notes;
    if (typeof notes !== 'string') {
      return null;
    }
    return firstUrlInText(notes);
  }
  function linkFromTitleUrl(task) {
    return firstUrlInText(typeof task.title === 'string' ? task.title : '');
  }
  function linkFromTimesheetDescriptionHeadLines(task) {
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
  function isJiraIssueTask(task) {
    return (
      task.issueType != null && String(task.issueType).trim().toUpperCase() === 'JIRA'
    );
  }
  function extractJiraIssueKeyFromIssueId(task) {
    if (task.issueId == null) {
      return null;
    }
    const k = String(task.issueId).trim();
    return k.length > 0 ? k : null;
  }
  function parseJiraKeyFromTitle(title) {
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
  function buildJiraBrowseUrlForKey(issueKey) {
    const key = issueKey.trim();
    if (!key) {
      return null;
    }
    const base = JIRA_BROWSE_BASE_URL.trim().replace(/\/+$/, '');
    return `${base}/browse/${encodeURIComponent(key)}`;
  }
  function resolveJiraBrowseLinkWithParentWalk(task, tasksById) {
    let current = task;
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
  function resolveTaskLinkForApi(task, tasksById) {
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
  function mergeTasksToMap(active, archived) {
    const m = /* @__PURE__ */ new Map();
    for (const t of archived) {
      m.set(t.id, t);
    }
    for (const t of active) {
      m.set(t.id, t);
    }
    return m;
  }
  function localDateYmd(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  var PERSIST_VERSION = 2;
  var MAX_SENT_KEYS = 400;
  function escapeHtmlAttr(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  async function loadPersist() {
    try {
      const raw = await PluginAPI.loadSyncedData();
      if (!raw) {
        return { sent: {} };
      }
      const parsed = JSON.parse(raw);
      const v = parsed.v;
      if ((v !== 1 && v !== 2) || !parsed.sent || typeof parsed.sent !== 'object') {
        return { sent: {} };
      }
      const out = { sent: { ...parsed.sent } };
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
  async function savePersist(shape) {
    const sent = { ...(shape.sent ?? {}) };
    const keys = Object.keys(sent);
    if (keys.length > MAX_SENT_KEYS) {
      keys.sort();
      for (let i = 0; i < keys.length - MAX_SENT_KEYS; i++) {
        delete sent[keys[i]];
      }
    }
    const payload = { v: PERSIST_VERSION, sent };
    if (shape.apiKey !== void 0) {
      payload.apiKey = shape.apiKey;
    }
    if (shape.email !== void 0) {
      payload.email = shape.email;
    }
    if (shape.defaultActivityType !== void 0) {
      payload.defaultActivityType = shape.defaultActivityType;
    }
    await PluginAPI.persistDataSynced(JSON.stringify(payload));
  }
  function syncKey(ymd, taskId) {
    return `${ymd}:${taskId}`;
  }
  async function getSettings() {
    const persist = await loadPersist();
    let apiKey = persist.apiKey?.trim();
    let email = persist.email?.trim();
    let defaultActivityType = persist.defaultActivityType;
    if (!apiKey || !email) {
      const cfg = await PluginAPI.getConfig();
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
  async function openRedRocketSettingsDialog() {
    const persist = await loadPersist();
    const legacy = await PluginAPI.getConfig();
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
        { label: 'Cancel', onClick: () => void 0 },
        {
          label: 'Save',
          color: 'primary',
          raised: true,
          icon: 'save',
          onClick: async () => {
            const apiEl = document.getElementById('rr-cfg-api-key');
            const emailEl = document.getElementById('rr-cfg-email');
            const actEl = document.getElementById('rr-cfg-activity');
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
  function projectByIdMap(projects) {
    const m = /* @__PURE__ */ new Map();
    for (const p of projects) {
      m.set(p.id, p);
    }
    return m;
  }
  async function loadTagByIdMap() {
    const out = /* @__PURE__ */ new Map();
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
          out.set(t.id, t);
        }
      }
    } catch {}
    return out;
  }
  var EMPTY_TAG_BY_ID = /* @__PURE__ */ new Map();
  function resolveActivityType(task, settings, tagById) {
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
  async function postTimesheetEntry(apiKey, body) {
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
  async function syncTaskIfNeeded(
    task,
    ymd,
    projects,
    settings,
    persist,
    context,
    options,
    tasksById,
    tagById,
  ) {
    const key = syncKey(ymd, task.id);
    if (persist.sent?.[key]) {
      return 'skipped';
    }
    const ms = getTrackedMsForDay(task, ymd);
    const hours = msToApiHours(ms);
    if (hours === null) {
      if (context === 'taskComplete') {
        PluginAPI.log.info(
          `[redrocket-timesheet-sync] skip taskComplete: no entry for ${ymd} (need \u226515 minutes tracked today; uses timeSpentOnDay and Jira/GitHub issueTimeTracked). task="${truncateUtf16(task.title || '', 48)}" id=${task.id}`,
        );
      }
      return 'skipped';
    }
    const project = task.projectId ? projects.get(task.projectId) : void 0;
    const projectCode = project ? extractProjectCode(project.title) : 'NO_PROJECT';
    const body = {
      email: settings.email,
      date: ymd,
      projectCode,
      activityType: resolveActivityType(task, settings, tagById ?? EMPTY_TAG_BY_ID),
      hours,
      description: buildTimesheetEntryDescription(task),
      link: resolveTaskLinkForApi(task, tasksById),
      isOvertime: false,
    };
    const result = await postTimesheetEntry(settings.apiKey, body);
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
        msg: `Timesheet: logged ${hours}h \u2014 ${truncateUtf16(task.title, 48)}`,
        type: 'SUCCESS',
      });
    }
    return 'posted';
  }
  async function onTaskComplete(payload) {
    const settings = await getSettings();
    if (!settings) {
      return;
    }
    const task = payload.task;
    const ymd = localDateYmd(/* @__PURE__ */ new Date());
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
      void 0,
      tasksById,
      tagById,
    );
  }
  async function onFinishDay(payload) {
    const settings = await getSettings();
    if (!settings) {
      return;
    }
    const ymd =
      payload &&
      typeof payload.date === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(payload.date)
        ? payload.date
        : localDateYmd(/* @__PURE__ */ new Date());
    const projects = projectByIdMap(await PluginAPI.getAllProjects());
    const persist = await loadPersist();
    const active = await PluginAPI.getTasks();
    const archived = await PluginAPI.getArchivedTasks();
    const seen = /* @__PURE__ */ new Set();
    const list = [];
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
    const tasksById = /* @__PURE__ */ new Map();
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
  PluginAPI.registerHook('taskComplete', (p) => {
    void onTaskComplete(p);
  });
  PluginAPI.registerHook('finishDay', (p) => {
    void onFinishDay(p);
  });
  function registerRedRocketSettingsUi() {
    const open = () => {
      void openRedRocketSettingsDialog();
    };
    const withOptionalCfg = PluginAPI;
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
})();
