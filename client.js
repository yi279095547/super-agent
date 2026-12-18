/**
 * dsh-super-agent — browser half.
 *
 * Adds two Web entry points for Router management:
 *  - a session context-menu action that opens a Router dialog for that session;
 *  - a Settings page that lists, creates and edits Routers.
 *
 * Both use the Host's authenticated `/api/super-agent/*` routes, so the rules
 * for workspace root, directory layout and preset adoption stay in one place
 * on the Host. No Harness Client package is imported at runtime.
 */
window.__ModuleLoader__.load({
  id: 'dsh-super-agent',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require('react');
    var h = React.createElement;

    var NS = 'superAgentUi';
    var ROUTER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
    var ROUTER_ID_MAX = 64;
    var NOTIFY_MODES = ['all', 'attention-only', 'silent'];
    var RESERVED_IDS = ['con', 'prn', 'aux', 'nul', 'tmp', '.superagent'];

    var zh = {
      settingsNav: 'Super Agent Router',
      menuLabel: '设置 Router',
      backToSession: '返回会话',
      tabRouters: '已有 Router',
      tabCreate: '创建',
      tabBind: '绑定已有会话',
      title: 'Super Agent Router',
      intro: '每个 Router 是一个独立的协调会话，拥有自己的工作目录并可分发 Worker 任务。可以在会话右上方「⋯」菜单中把当前会话设为 Router，或在此处创建和管理 Router。',
      routersTitle: '已有 Router',
      noRouters: '还没有 Router。',
      createTitle: '新建 Router',
      sessionTitle: 'Super Agent Router',
      sessionEditTitle: 'Router 设置',
      sessionNotRouter: '这个会话还不是 Router。将它设为 Router 后，它就能分发、监控 Worker 任务并接收完成通知。',
      sessionIsRouter: '这个会话已经是 Router。可以在下面修改它的显示信息和通知策略。',
      sessionWillCreateNew: '绑定会直接使用这个会话，不会新建会话。',
      routerId: 'Router ID',
      routerIdHint: '默认自动生成一个随机 UUID，也可以改成小写字母、数字和连字符（如 work、daily）。创建后不可修改。',
      name: '显示名称',
      scope: '职责范围',
      instructions: '补充指令',
      instructionsPlaceholder: '写给这个 Router 的长期工作说明，例如关注哪些项目、如何拆分任务、汇报格式等。',
      notifyMode: '通知策略',
      allowDirectExecution: '允许 Router 直接执行任务',
      allowDirectExecutionHint: '默认关闭：Router 只能协调和派发 Worker，执行类工具会被禁用。开启后 Router 可以像普通会话一样直接调用执行工具（适合需要自己动手的小任务）；建议仍把长任务交给 Worker。',
      syncWorkerModelWhileRunning: 'Router 切换模型时，运行中的 Worker 也立即切换',
      syncWorkerModelWhileRunningHint: '默认关闭：Worker 只在新派发或重试（发送新指令 / 恢复任务）时同步 Router 当前模型，运行中的 Worker 不会中途切模型。开启后 Router 一换模型，所有活跃 Worker（包括正在执行的）会立即使用新模型。',
      notifyAll: '所有任务结束都通知',
      notifyAttention: '仅在需要关注时通知',
      notifySilent: '静默（不通知）',
      workspace: '工作目录',
      workspaceHint: 'Router 自己的目录是 <工作目录>/<Router ID>，Worker 都在其中运行。',
      directory: '工作目录路径',
      directoryPlaceholder: '/data/im',
      sessionLabel: '会话 ID',
      routerDir: 'Router 目录',
      status: '状态',
      live: '在线',
      offline: '离线',
      tasks: '任务',
      activeTasks: '进行中',
      showTasks: '展开 Worker 任务列表',
      hideTasks: '收起 Worker 任务列表',
      noTasks: '还没有任务。',
      taskWorkerLive: 'Worker 在线',
      taskWorkerOffline: 'Worker 离线',
      statusQueued: '排队中',
      statusRunning: '运行中',
      statusWaitingInput: '等待输入',
      statusDone: '已完成',
      statusFailed: '失败',
      statusCancelled: '已取消',
      statusArchived: '已归档',
      edit: '编辑',
      save: '保存',
      saving: '保存中…',
      create: '创建 Router',
      creating: '创建中…',
      openSession: '打开会话',
      cancel: '取消',
      close: '关闭',
      refresh: '刷新',
      loading: '加载中…',
      created: 'Router 已创建。',
      saved: '已保存。',
      createFailed: '创建失败：',
      saveFailed: '保存失败：',
      loadFailed: '加载失败：',
      required: '请填写必填项。',
      openNewSession: '打开新建的 Router 会话',
      adoptNotice: '此会话已设为 Router。',
      actionCreated: 'Router 已创建。',
      menuLoadError: '无法读取该会话信息：',
      noWorkspaces: '没有可用的工作区，请填写工作目录路径。',
      sidebarEntry: '侧边栏入口',
      sidebarAuto: '自动（有 Router 时显示）',
      sidebarShow: '始终显示',
      sidebarHide: '始终隐藏',
      sidebarEntryHint: '控制主侧边栏中的 Super Agent Router 入口。隐藏后仍可在「设置 → Super Agent Router」进入，不影响 Router 运行。',
      bindTitle: '绑定已有会话',
      bindHint: '选择一个已有会话直接设为 Router。绑定不会新建会话，也不会改动该会话的历史；Router 能力由插件提供。',
      bindSelect: '选择已有会话',
      bindNoSessions: '没有可绑定的会话。',
      bindAlreadyRouter: '已是 Router',
      bindSubmit: '绑定为 Router',
      bindBusy: '绑定中…',
      bindDone: '已绑定为 Router。',
      bindNewSession: '已绑定为 Router。',
      noSessionSelected: '请选择一个会话。',
      sidebarSaved: '侧边栏入口设置已保存。',
      sidebarSaveFailed: '保存侧边栏入口设置失败：',
      sessionsLoadFailed: '加载会话列表失败：',
      delete: '删除 Router',
      deleting: '删除中…',
      deleteConfirm: '确认删除',
      deleteFailed: '删除失败：',
      deleteHint: '删除 Router 会移除它的管理记录和通知绑定；任务记录与 Worker 会话会保留。',
      deleted: 'Router 已删除。',
    };

    var en = {
      settingsNav: 'Super Agent Routers',
      menuLabel: 'Router settings',
      backToSession: 'Back to session',
      tabRouters: 'Routers',
      tabCreate: 'Create',
      tabBind: 'Bind existing session',
      title: 'Super Agent Router',
      intro: 'Each Router is a dedicated coordinator session with its own work directory that can dispatch Worker tasks. Use the session "⋯" menu to turn a session into a Router, or create and manage Routers here.',
      routersTitle: 'Routers',
      noRouters: 'No Routers yet.',
      createTitle: 'New Router',
      sessionTitle: 'Super Agent Router',
      sessionEditTitle: 'Router settings',
      sessionNotRouter: 'This session is not a Router yet. Make it a Router so it can dispatch and monitor Worker tasks and receive completion notices.',
      sessionIsRouter: 'This session is already a Router. Edit its display details and notification policy below.',
      sessionWillCreateNew: 'Binding uses this session directly and does not create a new session.',
      routerId: 'Router ID',
      routerIdHint: 'A random UUID is generated by default; you can change it to lowercase letters, digits and hyphens (e.g. work, daily). Cannot change after creation.',
      name: 'Display name',
      scope: 'Scope',
      instructions: 'Instructions',
      instructionsPlaceholder: 'Long-lived working notes for this Router, such as focus projects, how to split tasks, and reporting format.',
      notifyMode: 'Notification policy',
      allowDirectExecution: 'Allow Router to execute tasks directly',
      allowDirectExecutionHint: 'Off by default: the Router may only coordinate and dispatch Workers, and execution tools are disabled. When enabled, the Router can call execution tools like an ordinary session (useful for small tasks it should handle itself); long-running work should still go to Workers.',
      syncWorkerModelWhileRunning: 'Switch running Workers when the Router changes model',
      syncWorkerModelWhileRunningHint: 'Off by default: Workers sync the Router current model only when newly dispatched or retried (a new instruction or restoring a task); a running Worker keeps its model. When enabled, every live Worker (including running ones) switches immediately when the Router changes model.',
      notifyAll: 'Notify after every task',
      notifyAttention: 'Notify only when attention is needed',
      notifySilent: 'Silent (never notify)',
      workspace: 'Workspace',
      workspaceHint: 'The Router directory is <workspace>/<Router ID>; Workers run inside it.',
      directory: 'Workspace path',
      directoryPlaceholder: '/data/im',
      sessionLabel: 'Session ID',
      routerDir: 'Router directory',
      status: 'Status',
      live: 'Live',
      offline: 'Offline',
      tasks: 'Tasks',
      activeTasks: 'Active',
      showTasks: 'Show Worker task list',
      hideTasks: 'Hide Worker task list',
      noTasks: 'No tasks yet.',
      taskWorkerLive: 'Worker live',
      taskWorkerOffline: 'Worker offline',
      statusQueued: 'Queued',
      statusRunning: 'Running',
      statusWaitingInput: 'Waiting for input',
      statusDone: 'Done',
      statusFailed: 'Failed',
      statusCancelled: 'Cancelled',
      statusArchived: 'Archived',
      edit: 'Edit',
      save: 'Save',
      saving: 'Saving…',
      create: 'Create Router',
      creating: 'Creating…',
      openSession: 'Open session',
      cancel: 'Cancel',
      close: 'Close',
      refresh: 'Refresh',
      loading: 'Loading…',
      created: 'Router created.',
      saved: 'Saved.',
      createFailed: 'Create failed: ',
      saveFailed: 'Save failed: ',
      loadFailed: 'Load failed: ',
      required: 'Required fields are missing.',
      openNewSession: 'Open the new Router session',
      adoptNotice: 'This session is now a Router.',
      actionCreated: 'Router created.',
      menuLoadError: 'Cannot read this session: ',
      noWorkspaces: 'No workspace is available; enter a workspace path.',
      sidebarEntry: 'Sidebar entry',
      sidebarAuto: 'Auto (show when a Router exists)',
      sidebarShow: 'Always show',
      sidebarHide: 'Always hide',
      sidebarEntryHint: 'Controls the Super Agent Router entry in the main sidebar. When hidden it is still reachable from Settings → Super Agent Router; Routers keep running.',
      bindTitle: 'Bind an existing session',
      bindHint: 'Choose an existing session and bind it as a Router directly. Binding creates no new session and leaves the conversation history unchanged; Router capabilities come from the plugin.',
      bindSelect: 'Existing session',
      bindNoSessions: 'No session is available to bind.',
      bindAlreadyRouter: 'Already a Router',
      bindSubmit: 'Bind as Router',
      bindBusy: 'Binding…',
      bindDone: 'Bound as a Router.',
      bindNewSession: 'Bound as a Router.',
      noSessionSelected: 'Choose a session.',
      sidebarSaved: 'Sidebar entry setting saved.',
      sidebarSaveFailed: 'Failed to save sidebar entry setting: ',
      sessionsLoadFailed: 'Failed to load sessions: ',
      delete: 'Delete Router',
      deleting: 'Deleting…',
      deleteConfirm: 'Confirm delete',
      deleteFailed: 'Delete failed: ',
      deleteHint: 'Deleting a Router removes its management record and notification bindings; task records and Worker sessions are preserved.',
      deleted: 'Router deleted.',
    };

    var dictionaries = { zh: zh, en: en };

    /* ── pure helpers ─────────────────────────────────────── */

    function routerIdError(value) {
      var id = typeof value === 'string' ? value.trim() : '';
      if (id === '') return 'required';
      if (id.length > ROUTER_ID_MAX) return 'routerIdTooLong';
      if (!ROUTER_ID_PATTERN.test(id)) return 'routerIdInvalid';
      if (RESERVED_IDS.indexOf(id) !== -1) return 'routerIdReserved';
      return null;
    }

    function randomRouterId() {
      var cryptoObject = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
      if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
        return String(cryptoObject.randomUUID()).toLowerCase();
      }
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (character) {
        var random = Math.floor(Math.random() * 16);
        var value = character === 'x' ? random : (random & 0x3) | 0x8;
        return value.toString(16);
      });
    }

    function emptyDraft() {
      return { routerId: randomRouterId(), name: '', scope: '', instructions: '', notifyMode: 'all', allowDirectExecution: false, syncWorkerModelWhileRunning: false };
    }

    function draftFromRouter(router) {
      return {
        routerId: router && typeof router.routerId === 'string' ? router.routerId : '',
        name: router && typeof router.name === 'string' ? router.name : '',
        scope: router && typeof router.scope === 'string' ? router.scope : '',
        instructions: router && typeof router.instructions === 'string' ? router.instructions : '',
        notifyMode: router && router.notifyPolicy && NOTIFY_MODES.indexOf(router.notifyPolicy.mode) !== -1
          ? router.notifyPolicy.mode : 'all',
        allowDirectExecution: router && router.allowDirectExecution === true,
        syncWorkerModelWhileRunning: router && router.syncWorkerModelWhileRunning === true,
      };
    }

    function payloadFromDraft(draft, includeRouterId) {
      var payload = {
        name: typeof draft.name === 'string' ? draft.name.trim() : '',
        scope: typeof draft.scope === 'string' ? draft.scope : '',
        instructions: typeof draft.instructions === 'string' ? draft.instructions : '',
        notifyMode: NOTIFY_MODES.indexOf(draft.notifyMode) !== -1 ? draft.notifyMode : 'all',
        allowDirectExecution: draft.allowDirectExecution === true,
        syncWorkerModelWhileRunning: draft.syncWorkerModelWhileRunning === true,
      };
      if (includeRouterId) payload.routerId = typeof draft.routerId === 'string' ? draft.routerId.trim() : '';
      return payload;
    }

    var TASK_STATUS_KEYS = {
      queued: 'statusQueued',
      running: 'statusRunning',
      waiting_input: 'statusWaitingInput',
      done: 'statusDone',
      failed: 'statusFailed',
      cancelled: 'statusCancelled',
      archived: 'statusArchived',
    };

    function taskStatusKey(status) {
      return TASK_STATUS_KEYS[status] || 'statusQueued';
    }

    function taskStatusLabel(t, status) {
      return t(taskStatusKey(status));
    }

    function sidebarEntryVisible(settings, routers) {
      var mode = settings && typeof settings.sidebarEntry === 'string' ? settings.sidebarEntry : 'auto';
      if (mode === 'show') return true;
      if (mode === 'hide') return false;
      return Array.isArray(routers) && routers.length > 0;
    }

    function messageOf(value) {
      if (value && typeof value === 'object') {
        if (value.error && typeof value.error.message === 'string') return value.error.message;
        if (typeof value.message === 'string') return value.message;
      }
      if (typeof value === 'string') return value;
      return 'Request failed';
    }

    function createStore(initial) {
      var snapshot = initial;
      var listeners = new Set();
      return {
        getSnapshot: function () { return snapshot; },
        subscribe: function (listener) {
          listeners.add(listener);
          return function () { listeners.delete(listener); };
        },
        set: function (next) {
          snapshot = next;
          listeners.forEach(function (listener) { listener(); });
        },
      };
    }

    function apiUrl(path) {
      if (typeof document !== 'undefined' && document.baseURI) return new URL(path, document.baseURI).href;
      return '/' + path;
    }

    async function apiRequest(method, path, body, signal) {
      var init = { method: method, credentials: 'same-origin', signal: signal };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      var response = await fetch(apiUrl(path), init);
      var value = null;
      try { value = await response.json(); } catch (_error) { value = null; }
      if (!response.ok) {
        var error = new Error(messageOf(value) || ('HTTP ' + response.status));
        error.status = response.status;
        throw error;
      }
      return value;
    }

    /* ── controller ───────────────────────────────────────── */

    function createController(ctx) {
      var t = ctx.locale.bind(NS);
      var store = createStore({
        status: 'idle', error: null, routers: [], workspaces: [], settings: { sidebarEntry: 'auto' },
        sessions: [], sessionsStatus: 'idle', sessionsError: null,
      });
      var dialog = createStore({ sessionId: null });
      var disposed = false;
      var activeRefresh = 0;
      var layout = null;

      function attachLayout(value) {
        layout = value;
      }

      function backToSession() {
        var service = layout ?? (typeof ctx.get === 'function' ? ctx.get('layout') : undefined) ?? ctx.layout;
        if (service && typeof service.selectPanel === 'function') {
          service.selectPanel(null);
          return true;
        }
        return false;
      }

      function refreshSessionList() {
        try {
          var sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
          if (sessions && typeof sessions.refresh === 'function') sessions.refresh();
        } catch (_error) {
          // The Host also broadcasts session additions; refresh is best-effort.
        }
      }

      async function refresh() {
        var token = ++activeRefresh;
        var previous = store.getSnapshot();
        store.set({
          status: previous.status === 'idle' ? 'loading' : previous.status,
          error: null,
          routers: previous.routers,
          workspaces: previous.workspaces,
          settings: previous.settings,
          sessions: previous.sessions,
          sessionsStatus: previous.sessionsStatus,
          sessionsError: previous.sessionsError,
          refreshing: true,
        });
        var sessionsRequest = apiRequest('GET', 'api/super-agent/sessions').then(
          function (value) { return { ok: true, value: value }; },
          function (error) { return { ok: false, error: error }; },
        );
        try {
          var value = await apiRequest('GET', 'api/super-agent/routers');
          var sessionsResult = await sessionsRequest;
          if (disposed || token !== activeRefresh) return { ok: true };
          var currentSessions = store.getSnapshot().sessions;
          store.set({
            status: 'ready',
            error: null,
            routers: Array.isArray(value.routers) ? value.routers : [],
            workspaces: Array.isArray(value.workspaces) ? value.workspaces : [],
            settings: value.settings && typeof value.settings === 'object' ? value.settings : { sidebarEntry: 'auto' },
            sessions: sessionsResult.ok && Array.isArray(sessionsResult.value.sessions)
              ? sessionsResult.value.sessions : currentSessions,
            sessionsStatus: sessionsResult.ok ? 'ready' : 'error',
            sessionsError: sessionsResult.ok ? null : messageOf(sessionsResult.error),
            refreshing: false,
          });
          return { ok: true };
        } catch (error) {
          var sessionsFallback = await sessionsRequest;
          if (disposed || token !== activeRefresh) return { ok: false, error: messageOf(error) };
          var current = store.getSnapshot();
          store.set({
            status: current.routers.length > 0 ? 'ready' : 'error',
            error: messageOf(error),
            routers: current.routers,
            workspaces: current.workspaces,
            settings: current.settings,
            sessions: sessionsFallback.ok && Array.isArray(sessionsFallback.value.sessions)
              ? sessionsFallback.value.sessions : current.sessions,
            sessionsStatus: sessionsFallback.ok ? 'ready' : 'error',
            sessionsError: sessionsFallback.ok ? null : messageOf(sessionsFallback.error),
            refreshing: false,
          });
          return { ok: false, error: messageOf(error) };
        }
      }

      async function create(payload) {
        var value = await apiRequest('POST', 'api/super-agent/router', payload);
        await refresh();
        refreshSessionList();
        return value;
      }

      async function save(routerId, draft) {
        var value = await apiRequest('PATCH', 'api/super-agent/router', Object.assign(
          { routerId: routerId }, payloadFromDraft(draft, false),
        ));
        await refresh();
        return value;
      }

      async function updateSettings(patch) {
        var value = await apiRequest('PATCH', 'api/super-agent/settings', patch);
        var settings = value && value.settings && typeof value.settings === 'object'
          ? value.settings : store.getSnapshot().settings;
        store.set(Object.assign({}, store.getSnapshot(), { settings: settings }));
        return value;
      }

      async function loadSession(sessionId, signal) {
        return apiRequest('GET', 'api/super-agent/session?sessionId=' + encodeURIComponent(sessionId), undefined, signal);
      }

      async function createFromSession(sessionId, draft) {
        var payload = Object.assign({ sessionId: sessionId }, payloadFromDraft(draft, true));
        var value = await apiRequest('POST', 'api/super-agent/router', payload);
        await refresh();
        refreshSessionList();
        return value;
      }

      async function remove(routerId) {
        var value = await apiRequest('DELETE', 'api/super-agent/router', { routerId: routerId });
        await refresh();
        refreshSessionList();
        return value;
      }

      function openSession(sessionId) {
        // `uiWorkspace` is an optional client service; uiWorkspace's own API
        // is `openSession` on the service proxy.
        var workspace = ctx.get('uiWorkspace');
        if (workspace && typeof workspace.openSession === 'function') {
          workspace.openSession(sessionId);
          return true;
        }
        return false;
      }

      return {
        store: store,
        dialog: dialog,
        sidebarEntries: null,
        syncSidebarEntry: null,
        face: {
          hooks: { routers: store },
          refresh: refresh,
          create: create,
          save: save,
          createFromSession: createFromSession,
          remove: remove,
          updateSettings: updateSettings,
          openSession: openSession,
          backToSession: backToSession,
        },
        modalFace: {
          hooks: { dialog: dialog },
          close: function () { dialog.set({ sessionId: null }); },
          loadSession: loadSession,
          createFromSession: createFromSession,
          save: save,
          remove: remove,
          openSession: openSession,
          t: t,
        },
        attachLayout: attachLayout,
        backToSession: backToSession,
        openDialog: function (sessionId) { dialog.set({ sessionId: sessionId }); },
        dispose: function () { disposed = true; },
      };
    }

    /* ── styles ───────────────────────────────────────────── */

    var css = [
      '.dsh-sa-section{display:flex;flex-direction:column;gap:12px;max-width:760px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
      '.dsh-sa-title{margin:0;font-size:16px;line-height:24px;font-weight:500}',
      '.dsh-sa-subtitle{margin:0;font-size:14px;line-height:22px;font-weight:500}',
      '.dsh-sa-intro{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}',
      '.dsh-sa-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-sa-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}',
      '.dsh-sa-success{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-success-primary)}',
      '.dsh-sa-card{display:flex;flex-direction:column;gap:10px;border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l3));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));border-radius:var(--dsw-radius-xl,12px);padding:12px 14px}',
      '.dsh-sa-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsh-sa-name{font-size:14px;line-height:22px;font-weight:500}',
      '.dsh-sa-tag{flex:none;padding:1px 6px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xs,6px);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-sa-tag-live{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.dsh-sa-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}',
      '.dsh-sa-meta{display:grid;grid-template-columns:minmax(90px,auto) minmax(0,1fr);gap:4px 12px;margin:0;font-size:12px;line-height:18px}',
      '.dsh-sa-meta dt{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-sa-meta dd{margin:0;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.dsh-sa-task-toggle{display:inline-flex;align-items:center;gap:4px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;padding:0 4px;margin:0 0 0 -4px;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
      '.dsh-sa-task-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-sa-task-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dsh-sa-caret{font-size:10px;line-height:1}',
      '.dsh-sa-tasks{display:flex;flex-direction:column;gap:6px;border-top:0.5px solid var(--dsw-alias-border-l2);padding-top:8px}',
      '.dsh-sa-task{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px}',
      '.dsh-sa-task-title{min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary)}',
      '.dsh-sa-task-meta{display:inline-flex;align-items:center;gap:4px;flex:none}',
      '.dsh-sa-tag-running{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}',
      '.dsh-sa-tag-failed{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.dsh-sa-tag-done{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.dsh-sa-tag-offline{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-sa-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dsh-sa-spacer{flex:1 1 auto}',
      '.dsh-sa-field{display:flex;flex-direction:column;gap:4px}',
      '.dsh-sa-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-sa-input,.dsh-sa-select,.dsh-sa-textarea{box-sizing:border-box;width:100%;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;outline:none}',
      '.dsh-sa-input,.dsh-sa-select{height:34px;padding:0 10px}',
      '.dsh-sa-textarea{min-height:96px;padding:7px 10px;resize:vertical}',
      '.dsh-sa-input:focus,.dsh-sa-select:focus,.dsh-sa-textarea:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 0.5px var(--dsw-alias-state-business-primary)}',
      '.dsh-sa-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary)}',
      '.dsh-sa-hint{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-sa-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px}',
      '.dsh-sa-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;box-sizing:border-box;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}',
      '.dsh-sa-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-sa-button:disabled{opacity:.5;cursor:default}',
      '.dsh-sa-button.dsh-sa-button-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary));color:var(--dsw-alias-label-primary-foreground,#ffffff);font-weight:500}',
      '.dsh-sa-button.dsh-sa-button-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary));color:var(--dsw-alias-label-primary-foreground,#ffffff)}',
      '.dsh-sa-button.dsh-sa-button-primary:disabled{color:var(--dsw-alias-label-primary-foreground,#ffffff)}',
      '.dsh-sa-button.dsh-sa-button-danger{border-color:transparent;background:transparent;color:var(--dsw-alias-state-error-primary)}',
      '.dsh-sa-button.dsh-sa-button-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-sa-page{box-sizing:border-box;height:100%;min-height:0;overflow:hidden;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1)}',
      '.dsh-sa-page-head{flex:none;display:flex;align-items:center;gap:12px;padding:14px clamp(20px,4vw,48px);border-bottom:0.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-sa-back{display:inline-flex;align-items:center;gap:4px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;padding:4px 6px;cursor:pointer}',
      '.dsh-sa-back:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-sa-back:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dsh-sa-tabs{flex:none;display:flex;align-items:flex-end;gap:22px;padding:0 clamp(20px,4vw,48px);border-bottom:0.5px solid var(--dsw-alias-border-l2);overflow-x:auto;scrollbar-width:none}',
      '.dsh-sa-tabs::-webkit-scrollbar{display:none}',
      '.dsh-sa-tab{flex:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:20px;padding:8px 1px 9px;margin-bottom:-0.5px;cursor:pointer;white-space:nowrap}',
      '.dsh-sa-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.dsh-sa-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-label-primary)}',
      '.dsh-sa-tab:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dsh-sa-page-body{flex:1;min-height:0;overflow-y:auto;padding:20px clamp(20px,4vw,48px) 32px;display:flex;justify-content:center}',
      '.dsh-sa-page-body .dsh-sa-section{width:100%}',
      '.dsh-sa-page .dsh-sa-grid{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}',
      '.dsh-sa-choice{display:flex;flex-direction:column;gap:6px}',
      '.dsh-sa-check{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-sa-note-block{padding:8px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2))}',
      '.dsh-sa-button-ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dsh-sa-button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dsh-sa-modal-backdrop{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.3));backdrop-filter:var(--dsw-mask-blur,blur(4px))}',
      '.dsh-sa-modal{box-sizing:border-box;width:min(560px,100%);max-height:calc(100vh - 48px);overflow:auto;display:flex;flex-direction:column;gap:12px;padding:18px 20px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl,14px);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-shadow-lv3,0 12px 32px rgba(0,0,0,.24))}',
      '.dsh-sa-modal-head{display:flex;align-items:center;gap:8px}',
      '.dsh-sa-modal-body{display:flex;flex-direction:column;gap:10px}',
      '.dsh-sa-modal-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px}',
      '@media (max-width:560px){.dsh-sa-grid{grid-template-columns:minmax(0,1fr)}}',
    ].join('');

    function StyleTag() {
      return h('style', { 'data-plugin-css': 'dsh-super-agent/ui' }, css);
    }

    /* ── shared fields ────────────────────────────────────── */

    function RouterFields(props) {
      var t = props.t;
      var draft = props.draft;
      var setDraft = props.setDraft;
      var idDisabled = props.idDisabled;
      var workspaces = props.workspaces;
      var source = props.source;
      var invalidId = props.idError;

      function set(field) {
        return function (event) { setDraft(Object.assign({}, draft, { [field]: event.target.value })); };
      }

      return h(React.Fragment, null,
        source === 'settings'
          ? h('div', { className: 'dsh-sa-field' },
            h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-workspace' }, t('workspace')),
            Array.isArray(workspaces) && workspaces.length > 0
              ? h('select', {
                id: 'dsh-sa-workspace', className: 'dsh-sa-select',
                value: props.workspaceValue,
                onChange: function (event) { props.setWorkspaceValue(event.target.value); },
              }, workspaces.map(function (workspace) {
                return h('option', { key: workspace.workspaceId, value: workspace.workspaceId },
                  workspace.title + ' — ' + workspace.path);
              }))
              : h('input', {
                id: 'dsh-sa-workspace', className: 'dsh-sa-input', type: 'text',
                value: props.cwdValue, placeholder: t('directoryPlaceholder'),
                onChange: function (event) { props.setCwdValue(event.target.value); },
              }),
            h('p', { className: 'dsh-sa-hint' }, Array.isArray(workspaces) && workspaces.length > 0 ? t('workspaceHint') : t('noWorkspaces')))
          : null,
        props.showId === false ? null : h('div', { className: 'dsh-sa-field' },
          h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-router-id' }, t('routerId')),
          h('input', {
            id: 'dsh-sa-router-id', className: 'dsh-sa-input', type: 'text',
            value: draft.routerId, disabled: idDisabled === true,
            'aria-invalid': invalidId ? 'true' : undefined,
            autoComplete: 'off', spellCheck: false,
            onChange: set('routerId'),
          }),
          h('p', { className: 'dsh-sa-hint' }, t('routerIdHint'))),
        h('div', { className: 'dsh-sa-grid' },
          h('div', { className: 'dsh-sa-field' },
            h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-name' }, t('name')),
            h('input', { id: 'dsh-sa-name', className: 'dsh-sa-input', type: 'text', value: draft.name, onChange: set('name') })),
          h('div', { className: 'dsh-sa-field' },
            h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-scope' }, t('scope')),
            h('input', { id: 'dsh-sa-scope', className: 'dsh-sa-input', type: 'text', value: draft.scope, onChange: set('scope') }))),
        h('div', { className: 'dsh-sa-field' },
          h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-instructions' }, t('instructions')),
          h('textarea', {
            id: 'dsh-sa-instructions', className: 'dsh-sa-textarea',
            value: draft.instructions, placeholder: t('instructionsPlaceholder'),
            onChange: set('instructions'),
          })),
        h('div', { className: 'dsh-sa-field' },
          h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-notify' }, t('notifyMode')),
          h('select', { id: 'dsh-sa-notify', className: 'dsh-sa-select', value: draft.notifyMode, onChange: set('notifyMode') },
            h('option', { value: 'all' }, t('notifyAll')),
            h('option', { value: 'attention-only' }, t('notifyAttention')),
            h('option', { value: 'silent' }, t('notifySilent')))),
        h('div', { className: 'dsh-sa-field' },
          h('label', { className: 'dsh-sa-check', htmlFor: 'dsh-sa-direct' },
            h('input', {
              id: 'dsh-sa-direct', type: 'checkbox',
              checked: draft.allowDirectExecution === true,
              onChange: function (event) {
                setDraft(Object.assign({}, draft, { allowDirectExecution: event.target.checked === true }));
              },
            }),
            h('span', null, t('allowDirectExecution'))),
          h('p', { className: 'dsh-sa-hint' }, t('allowDirectExecutionHint'))),
        h('div', { className: 'dsh-sa-field' },
          h('label', { className: 'dsh-sa-check', htmlFor: 'dsh-sa-sync-running' },
            h('input', {
              id: 'dsh-sa-sync-running', type: 'checkbox',
              checked: draft.syncWorkerModelWhileRunning === true,
              onChange: function (event) {
                setDraft(Object.assign({}, draft, { syncWorkerModelWhileRunning: event.target.checked === true }));
              },
            }),
            h('span', null, t('syncWorkerModelWhileRunning'))),
          h('p', { className: 'dsh-sa-hint' }, t('syncWorkerModelWhileRunningHint'))));
    }

    /* ── settings page ────────────────────────────────────── */

    function RouterCard(props) {
      var t = props.t;
      var router = props.router;
      var pair = React.useState(false);
      var editing = pair[0];
      var setEditing = pair[1];
      var draftPair = React.useState(draftFromRouter(router));
      var draft = draftPair[0];
      var setDraft = draftPair[1];
      var statusPair = React.useState({ busy: false, error: null, notice: null });
      var status = statusPair[0];
      var setStatus = statusPair[1];
      var confirmPair = React.useState(false);
      var confirming = confirmPair[0];
      var setConfirming = confirmPair[1];
      var tasksOpenPair = React.useState(false);
      var tasksOpen = tasksOpenPair[0];
      var setTasksOpen = tasksOpenPair[1];

      React.useEffect(function () { setDraft(draftFromRouter(router)); }, [router.updatedAt, router.notifyPolicy]);
      React.useEffect(function () {
        if (!tasksOpen || typeof props.refresh !== 'function') return undefined;
        var timer = setInterval(function () { void props.refresh(); }, 3000);
        return function () { clearInterval(timer); };
      }, [tasksOpen]);

      async function remove() {
        if (!confirming) { setConfirming(true); setStatus({ busy: false, error: null, notice: null }); return; }
        setStatus({ busy: true, error: null, notice: null });
        try {
          await props.remove(router.routerId);
          setConfirming(false);
          // Keep the Router settings page open. The refreshed Router list
          // removes this card; the page itself stays where the user was.
        } catch (error) {
          setStatus({ busy: false, error: t('deleteFailed') + messageOf(error), notice: null });
        }
      }

      async function save() {
        if (typeof draft.name === 'string' && draft.name.trim() === '') {
          setStatus({ busy: false, error: t('required'), notice: null });
          return;
        }
        setStatus({ busy: true, error: null, notice: null });
        try {
          await props.save(router.routerId, draft);
          setStatus({ busy: false, error: null, notice: t('saved') });
          setEditing(false);
        } catch (error) {
          setStatus({ busy: false, error: t('saveFailed') + messageOf(error), notice: null });
        }
      }

      return h('li', { className: 'dsh-sa-card' },
        h('div', { className: 'dsh-sa-head' },
          h('span', { className: 'dsh-sa-name' }, router.name || router.routerId),
          h('span', { className: 'dsh-sa-tag' }, router.routerId),
          h('span', { className: 'dsh-sa-tag' + (router.live ? ' dsh-sa-tag-live' : '') },
            router.live ? t('live') : t('offline')),
          router.scope ? h('span', { className: 'dsh-sa-tag' }, router.scope) : null,
          h('span', { className: 'dsh-sa-spacer' }),
          h('button', {
            type: 'button', className: 'dsh-sa-button',
            onClick: function () { setEditing(!editing); },
          }, editing ? t('cancel') : t('edit'))),
        h('dl', { className: 'dsh-sa-meta' },
          h('dt', null, t('sessionLabel')), h('dd', null, router.sessionId),
          h('dt', null, t('routerDir')), h('dd', null, router.routerDir),
          h('dt', null, t('tasks')),
          h('dd', null,
            h('button', {
              type: 'button',
              className: 'dsh-sa-task-toggle',
              'aria-expanded': tasksOpen,
              title: tasksOpen ? t('hideTasks') : t('showTasks'),
              onClick: function () { setTasksOpen(!tasksOpen); },
            },
            String(router.activeTaskCount || 0) + ' / ' + String(router.taskCount || 0),
            h('span', { className: 'dsh-sa-caret', 'aria-hidden': true }, tasksOpen ? '▾' : '▸')))),
        tasksOpen
          ? h('div', { className: 'dsh-sa-tasks' },
            (Array.isArray(router.tasks) && router.tasks.length > 0)
              ? router.tasks.map(function (task) {
                var statusKey = taskStatusKey(task.status);
                var badgeClass = 'dsh-sa-tag' + (
                  statusKey === 'statusRunning' || statusKey === 'statusWaitingInput'
                    ? ' dsh-sa-tag-running'
                    : statusKey === 'statusFailed' || statusKey === 'statusCancelled'
                      ? ' dsh-sa-tag-failed'
                      : statusKey === 'statusDone' ? ' dsh-sa-tag-done' : '');
                return h('div', { key: task.taskId, className: 'dsh-sa-task' },
                  h('span', { className: 'dsh-sa-task-title' }, task.title || task.taskId),
                  h('span', { className: badgeClass }, t(statusKey)),
                  task.workerSessionId
                    ? h('span', {
                      className: 'dsh-sa-tag' + (task.workerLive ? ' dsh-sa-tag-live' : ' dsh-sa-tag-offline'),
                    }, task.workerLive ? t('taskWorkerLive') : t('taskWorkerOffline'))
                    : null,
                  task.error ? h('span', { className: 'dsh-sa-task-title' }, task.error) : null);
              })
              : h('p', { className: 'dsh-sa-hint' }, t('noTasks')))
          : null,
        editing
          ? h(React.Fragment, null,
            h(RouterFields, {
              t: t, draft: draft, setDraft: setDraft, showId: false, source: 'router',
            }),
            status.error ? h('p', { className: 'dsh-sa-error', role: 'alert' }, status.error) : null,
            status.notice ? h('p', { className: 'dsh-sa-success', role: 'status' }, status.notice) : null,
            h('div', { className: 'dsh-sa-actions' },
              h('button', {
                type: 'button', className: 'dsh-sa-button dsh-sa-button-primary',
                disabled: status.busy, onClick: save,
              }, status.busy ? t('saving') : t('save')),
              h('button', {
                type: 'button', className: 'dsh-sa-button',
                onClick: function () {
                  props.openSession(router.sessionId);
                  if (typeof props.close === 'function') props.close();
                },
              }, t('openSession')),
              h('button', {
                type: 'button', className: 'dsh-sa-button dsh-sa-button-danger',
                disabled: status.busy, onClick: remove,
              }, status.busy ? t('deleting') : confirming ? t('deleteConfirm') : t('delete'))),
            confirming ? h('p', { className: 'dsh-sa-hint' }, t('deleteHint')) : null)
          : h('div', { className: 'dsh-sa-actions' },
            h('button', {
              type: 'button', className: 'dsh-sa-button dsh-sa-button-ghost',
              onClick: function () {
                props.openSession(router.sessionId);
                if (typeof props.close === 'function') props.close();
              },
            }, t('openSession'))));
    }

    function SidebarEntrySetting(props) {
      var t = props.t;
      var snap = props.useRouters(function (value) { return value; });
      var settings = snap.settings || { sidebarEntry: 'auto' };
      var current = ['auto', 'show', 'hide'].indexOf(settings.sidebarEntry) === -1 ? 'auto' : settings.sidebarEntry;
      var statusPair = React.useState({ busy: false, error: null, notice: null });
      var status = statusPair[0];
      var setStatus = statusPair[1];

      async function change(event) {
        var next = event.target.value;
        setStatus({ busy: true, error: null, notice: null });
        try {
          await props.updateSettings({ sidebarEntry: next });
          setStatus({ busy: false, error: null, notice: t('sidebarSaved') });
        } catch (error) {
          setStatus({ busy: false, error: t('sidebarSaveFailed') + messageOf(error), notice: null });
        }
      }

      return h('section', { className: 'dsh-sa-card dsh-sa-choice' },
        h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-sidebar-entry' }, t('sidebarEntry')),
        h('select', {
          id: 'dsh-sa-sidebar-entry', className: 'dsh-sa-select', value: current,
          disabled: status.busy, onChange: change,
        },
          h('option', { value: 'auto' }, t('sidebarAuto')),
          h('option', { value: 'show' }, t('sidebarShow')),
          h('option', { value: 'hide' }, t('sidebarHide'))),
        h('p', { className: 'dsh-sa-hint' }, t('sidebarEntryHint')),
        status.error ? h('p', { className: 'dsh-sa-error', role: 'alert' }, status.error) : null,
        status.notice ? h('p', { className: 'dsh-sa-success', role: 'status' }, status.notice) : null);
    }

    function BindExistingForm(props) {
      var t = props.t;
      var sessions = Array.isArray(props.sessions) ? props.sessions : [];
      var bindable = sessions.filter(function (session) { return session && session.sessionId && !session.routerId; });
      var pickPair = React.useState('');
      var picked = pickPair[0];
      var setPicked = pickPair[1];
      var draftPair = React.useState(emptyDraft());
      var draft = draftPair[0];
      var setDraft = draftPair[1];
      var statusPair = React.useState({ busy: false, error: null, notice: null, result: null });
      var status = statusPair[0];
      var setStatus = statusPair[1];
      var selected = bindable.some(function (session) { return session.sessionId === picked; }) ? picked : '';
      var selectedSession = bindable.find(function (session) { return session.sessionId === selected; });

      function pick(event) {
        var id = event.target.value;
        setPicked(id);
        var session = bindable.find(function (item) { return item.sessionId === id; });
        if (session && draft.name === '') setDraft(Object.assign({}, draft, { name: session.title || '' }));
      }

      async function submit() {
        var session = bindable.find(function (item) { return item.sessionId === selected; });
        if (!session) {
          setStatus({ busy: false, error: t('noSessionSelected'), notice: null, result: null });
          return;
        }
        if (routerIdError(draft.routerId)) {
          setStatus({ busy: false, error: t('required'), notice: null, result: null });
          return;
        }
        setStatus({ busy: true, error: null, notice: null, result: null });
        try {
          var value = await props.createFromSession(session.sessionId, draft);
          setStatus({
            busy: false, error: null,
            notice: value.createdNewSession ? t('bindNewSession') : t('bindDone'),
            result: value,
          });
        } catch (error) {
          setStatus({ busy: false, error: t('createFailed') + messageOf(error), notice: null, result: null });
        }
      }

      return h('div', { className: 'dsh-sa-card' },
        h('h3', { className: 'dsh-sa-subtitle' }, t('bindTitle')),
        h('p', { className: 'dsh-sa-hint' }, t('bindHint')),
        props.sessionsError ? h('p', { className: 'dsh-sa-error', role: 'alert' }, t('sessionsLoadFailed') + props.sessionsError) : null,
        h('div', { className: 'dsh-sa-field' },
          h('label', { className: 'dsh-sa-label', htmlFor: 'dsh-sa-bind-session' }, t('bindSelect')),
          bindable.length === 0
            ? h('p', { className: 'dsh-sa-note' }, t('bindNoSessions'))
            : h('select', {
              id: 'dsh-sa-bind-session', className: 'dsh-sa-select', value: selected, onChange: pick,
            },
              h('option', { value: '' }, t('bindSelect')),
              sessions.map(function (session) {
                var label = (session.title || session.sessionId) + ' — ' + (session.cwd || '');
                if (session.routerId) label += ' (' + t('bindAlreadyRouter') + ')';
                return h('option', {
                  key: session.sessionId, value: session.sessionId, disabled: !!session.routerId,
                }, label);
              }))),
        selectedSession
          ? h('dl', { className: 'dsh-sa-meta' },
            h('dt', null, t('sessionLabel')), h('dd', null, selectedSession.sessionId),
            selectedSession.cwd ? h('dt', null, t('workspace')) : null,
            selectedSession.cwd ? h('dd', null, selectedSession.cwd) : null)
          : null,
        bindable.length === 0 ? null : h(RouterFields, {
          t: t, draft: draft, setDraft: setDraft, showId: true, source: 'session',
          idError: draft.routerId !== '' && routerIdError(draft.routerId) !== null,
        }),
        status.error ? h('p', { className: 'dsh-sa-error', role: 'alert' }, status.error) : null,
        status.notice ? h('p', { className: 'dsh-sa-success', role: 'status' }, status.notice) : null,
        status.result && status.result.router
          ? h('dl', { className: 'dsh-sa-meta' },
            h('dt', null, t('routerDir')), h('dd', null, status.result.router.routerDir))
          : null,
        status.result && status.result.createdNewSession && status.result.sessionId
          ? h('div', { className: 'dsh-sa-actions' },
            h('button', {
              type: 'button', className: 'dsh-sa-button',
              onClick: function () { props.openSession(status.result.sessionId); },
            }, t('openNewSession')))
          : null,
        bindable.length === 0 ? null : h('div', { className: 'dsh-sa-actions' },
          h('button', {
            type: 'button', className: 'dsh-sa-button dsh-sa-button-primary',
            disabled: status.busy || selected === '', onClick: submit,
          }, status.busy ? t('bindBusy') : t('bindSubmit'))));
    }

    function CreateRouterForm(props) {
      var t = props.t;
      var draftPair = React.useState(emptyDraft());
      var draft = draftPair[0];
      var setDraft = draftPair[1];
      var workspacePair = React.useState(props.workspaces.length > 0 ? props.workspaces[0].workspaceId : '');
      var selectedWorkspace = workspacePair[0];
      var setWorkspaceValue = workspacePair[1];
      var knownWorkspace = props.workspaces.some(function (workspace) { return workspace.workspaceId === selectedWorkspace; });
      var workspaceValue = knownWorkspace ? selectedWorkspace : (props.workspaces.length > 0 ? props.workspaces[0].workspaceId : '');
      var cwdPair = React.useState('');
      var cwdValue = cwdPair[0];
      var setCwdValue = cwdPair[1];
      var statusPair = React.useState({ busy: false, error: null, notice: null, result: null });
      var status = statusPair[0];
      var setStatus = statusPair[1];

      async function submit() {
        var idError = routerIdError(draft.routerId);
        if (idError) {
          setStatus({ busy: false, error: t('required'), notice: null, result: null });
          return;
        }
        if (props.workspaces.length === 0 && cwdValue.trim() === '') {
          setStatus({ busy: false, error: t('required'), notice: null, result: null });
          return;
        }
        setStatus({ busy: true, error: null, notice: null, result: null });
        try {
          var payload = payloadFromDraft(draft, true);
          if (props.workspaces.length > 0) payload.workspaceId = workspaceValue;
          else payload.cwd = cwdValue.trim();
          var created = await props.create(payload);
          setDraft(emptyDraft());
          setStatus({ busy: false, error: null, notice: t('created'), result: created });
        } catch (error) {
          setStatus({ busy: false, error: t('createFailed') + messageOf(error), notice: null, result: null });
        }
      }

      return h('div', { className: 'dsh-sa-card' },
        h('h3', { className: 'dsh-sa-subtitle' }, t('createTitle')),
        h(RouterFields, {
          t: t, draft: draft, setDraft: setDraft, showId: true, source: 'settings',
          workspaces: props.workspaces, workspaceValue: workspaceValue, setWorkspaceValue: setWorkspaceValue,
          cwdValue: cwdValue, setCwdValue: setCwdValue,
          idError: draft.routerId !== '' && routerIdError(draft.routerId) !== null,
        }),
        status.error ? h('p', { className: 'dsh-sa-error', role: 'alert' }, status.error) : null,
        status.notice ? h('p', { className: 'dsh-sa-success', role: 'status' }, status.notice) : null,
        h('div', { className: 'dsh-sa-actions' },
          h('button', {
            type: 'button', className: 'dsh-sa-button dsh-sa-button-primary',
            disabled: status.busy, onClick: submit,
          }, status.busy ? t('creating') : t('create')),
          status.result && status.result.createdNewSession && status.result.sessionId
            ? h('button', {
              type: 'button', className: 'dsh-sa-button',
              onClick: function () {
                props.openSession(status.result.sessionId);
                if (typeof props.close === 'function') props.close();
              },
            }, t('openNewSession'))
            : null));
    }

    /** Router inventory + sidebar setting, shared by the page tab and Settings. */
    function RouterList(props) {
      var t = props.t;
      var snap = props.useRouters(function (value) { return value; });

      return h(React.Fragment, null,
        props.showSidebarSetting === false
          ? null
          : h(SidebarEntrySetting, { t: t, useRouters: props.useRouters, updateSettings: props.updateSettings }),
        snap.error ? h('p', { className: 'dsh-sa-error', role: 'alert' }, t('loadFailed') + snap.error) : null,
        h('div', { className: 'dsh-sa-actions' },
          h('h3', { className: 'dsh-sa-subtitle' }, t('routersTitle')),
          h('span', { className: 'dsh-sa-spacer' }),
          h('button', {
            type: 'button', className: 'dsh-sa-button dsh-sa-button-ghost',
            disabled: snap.refreshing, onClick: function () { void props.refresh(); },
          }, t('refresh'))),
        snap.status === 'loading' && snap.routers.length === 0
          ? h('p', { className: 'dsh-sa-note' }, t('loading'))
          : snap.routers.length === 0
            ? h('p', { className: 'dsh-sa-note' }, t('noRouters'))
            : h('ul', { className: 'dsh-sa-list' },
              snap.routers.map(function (router) {
                return h(RouterCard, {
                  key: router.routerId, t: t, router: router,
                  save: props.save, remove: props.remove, openSession: props.openSession, close: props.close,
                  refresh: props.refresh,
                });
              })));
    }

    function SettingsSection(props) {
      var t = props.t;
      var snap = props.useRouters(function (value) { return value; });
      React.useEffect(function () { void props.refresh(); }, []);

      return h('div', { className: 'dsh-sa-section' },
        h(StyleTag, null),
        h('h2', { className: 'dsh-sa-title' }, t('title')),
        h('p', { className: 'dsh-sa-intro' }, t('intro')),
        h(RouterList, props),
        h(CreateRouterForm, {
          t: t, workspaces: snap.workspaces || [], create: props.create,
          openSession: props.openSession, close: props.close,
        }),
        h(BindExistingForm, {
          t: t, sessions: snap.sessions || [], sessionsError: snap.sessionsError || null,
          createFromSession: props.createFromSession,
          openSession: props.openSession, close: props.close,
        }));
    }

    /* ── session dialog ───────────────────────────────────── */

    function RouterDialog(props) {
      var t = props.t;
      var state = props.useDialog(function (value) { return value; });
      var sessionId = state.sessionId;
      var loadPair = React.useState({ status: 'idle', error: null, router: null, session: null, exists: false });
      var loaded = loadPair[0];
      var setLoaded = loadPair[1];
      var draftPair = React.useState(emptyDraft());
      var draft = draftPair[0];
      var setDraft = draftPair[1];
      var statusPair = React.useState({ busy: false, error: null, notice: null, result: null });
      var status = statusPair[0];
      var setStatus = statusPair[1];
      var confirmPair = React.useState(false);
      var confirming = confirmPair[0];
      var setConfirming = confirmPair[1];
      var dialogRef = React.useRef(null);

      React.useEffect(function () {
        if (sessionId === null || sessionId === undefined) return;
        var controller = new AbortController();
        setLoaded({ status: 'loading', error: null, router: null, session: null, exists: false });
        setStatus({ busy: false, error: null, notice: null, result: null });
        setConfirming(false);
        setDraft(emptyDraft());
        props.loadSession(sessionId, controller.signal).then(function (value) {
          if (controller.signal.aborted) return;
          setLoaded({
            status: 'ready',
            error: null,
            router: value.router || null,
            session: value.session || null,
            exists: value.exists === true,
          });
          if (value.router) setDraft(draftFromRouter(value.router));
        }).catch(function (error) {
          if (controller.signal.aborted) return;
          setLoaded({ status: 'error', error: messageOf(error), router: null, session: null, exists: false });
        });
        return function () { controller.abort(); };
      }, [sessionId]);

      React.useEffect(function () {
        if (sessionId === null || sessionId === undefined) return undefined;
        function onKey(event) {
          if (event.key === 'Escape') { event.stopPropagation(); props.close(); }
        }
        document.addEventListener('keydown', onKey);
        if (dialogRef.current && typeof dialogRef.current.focus === 'function') dialogRef.current.focus();
        return function () { document.removeEventListener('keydown', onKey); };
      }, [sessionId]);

      if (sessionId === null || sessionId === undefined) return null;

      var router = loaded.router;
      var info = loaded.session;
      var canAdoptInPlace = info !== null && info !== undefined && info.canAdoptInPlace === true;
      var idError = router ? null : (draft.routerId !== '' ? routerIdError(draft.routerId) : null);

      async function remove() {
        if (!router) return;
        if (!confirming) { setConfirming(true); setStatus({ busy: false, error: null, notice: null, result: null }); return; }
        setStatus({ busy: true, error: null, notice: null, result: null });
        try {
          await props.remove(router.routerId);
          // Deleting the Router leaves this same session available for a new
          // binding, so reload the dialog instead of closing the settings page.
          var next = null;
          if (typeof props.loadSession === 'function') {
            try { next = await props.loadSession(sessionId); } catch (_error) { next = null; }
          }
          setConfirming(false);
          setDraft(emptyDraft());
          setLoaded({
            status: 'ready',
            error: null,
            router: next && next.router ? next.router : null,
            session: next && next.session ? next.session : info,
            exists: next ? next.exists !== false : true,
          });
          setStatus({
            busy: false, error: null, result: null,
            notice: next && next.router ? null : t('deleted'),
          });
        } catch (error) {
          setStatus({ busy: false, error: t('deleteFailed') + messageOf(error), notice: null, result: null });
        }
      }

      async function submit() {
        if (router) {
          if (draft.name.trim() === '') {
            setStatus({ busy: false, error: t('required'), notice: null, result: null });
            return;
          }
          setStatus({ busy: true, error: null, notice: null, result: null });
          try {
            await props.save(router.routerId, draft);
            setStatus({ busy: false, error: null, notice: t('saved'), result: null });
          } catch (error) {
            setStatus({ busy: false, error: t('saveFailed') + messageOf(error), notice: null, result: null });
          }
          return;
        }
        if (routerIdError(draft.routerId)) {
          setStatus({ busy: false, error: t('required'), notice: null, result: null });
          return;
        }
        setStatus({ busy: true, error: null, notice: null, result: null });
        try {
          var value = await props.createFromSession(sessionId, draft);
          setStatus({
            busy: false,
            error: null,
            notice: value.createdNewSession ? t('actionCreated') : t('adoptNotice'),
            result: value,
          });
        } catch (error) {
          setStatus({ busy: false, error: t('createFailed') + messageOf(error), notice: null, result: null });
        }
      }

      var body;
      if (loaded.status === 'loading') {
        body = h('p', { className: 'dsh-sa-note' }, t('loading'));
      } else if (loaded.status === 'error') {
        body = h('p', { className: 'dsh-sa-error', role: 'alert' }, t('menuLoadError') + loaded.error);
      } else if (loaded.status === 'ready' && loaded.exists === false) {
        body = h('p', { className: 'dsh-sa-error', role: 'alert' }, t('menuLoadError') + sessionId);
      } else if (status.result) {
        body = h(React.Fragment, null,
          h('p', { className: 'dsh-sa-success', role: 'status' }, status.notice),
          h('dl', { className: 'dsh-sa-meta' },
            h('dt', null, t('sessionLabel')), h('dd', null, status.result.sessionId || sessionId),
            status.result.router ? h('dt', null, t('routerDir')) : null,
            status.result.router ? h('dd', null, status.result.router.routerDir) : null),
          status.result.createdNewSession
            ? h('div', { className: 'dsh-sa-actions' },
              h('button', {
                type: 'button', className: 'dsh-sa-button dsh-sa-button-primary',
                onClick: function () {
                  props.openSession(status.result.sessionId);
                  props.close();
                },
              }, t('openNewSession')))
            : null);
      } else {
        body = h(React.Fragment, null,
          h('p', { className: 'dsh-sa-intro' },
            router ? t('sessionIsRouter')
              : info && info.canAdoptInPlace === false ? t('sessionWillCreateNew')
                : t('sessionNotRouter')),
          router ? null : h('dl', { className: 'dsh-sa-meta' },
            h('dt', null, t('sessionLabel')), h('dd', null, sessionId),
            info && info.cwd ? h('dt', null, t('workspace')) : null,
            info && info.cwd ? h('dd', null, info.cwd) : null),
          h(RouterFields, {
            t: t, draft: draft, setDraft: setDraft,
            showId: !router, idDisabled: !!router, source: 'session',
            idError: idError,
          }),
          status.error ? h('p', { className: 'dsh-sa-error', role: 'alert' }, status.error) : null,
          status.notice ? h('p', { className: 'dsh-sa-success', role: 'status' }, status.notice) : null,
          router ? null : h('p', { className: 'dsh-sa-note' },
            info && info.canAdoptInPlace === false
              ? t('sessionWillCreateNew')
              : t('workspaceHint') + (info && info.cwd ? ' ' + info.cwd + '/' + (draft.routerId || '<id>') : '')));
      }

      return h('div', {
        className: 'dsh-sa-modal-backdrop',
        onClick: function (event) { if (event.target === event.currentTarget) props.close(); },
      },
        h(StyleTag, null),
        h('div', {
          className: 'dsh-sa-modal', role: 'dialog', 'aria-modal': 'true',
          'aria-label': router ? t('sessionEditTitle') : t('sessionTitle'),
          tabIndex: -1, ref: dialogRef,
        },
          h('div', { className: 'dsh-sa-modal-head' },
            h('h2', { className: 'dsh-sa-title' }, router ? t('sessionEditTitle') : t('sessionTitle')),
            h('span', { className: 'dsh-sa-spacer' }),
            h('button', {
              type: 'button', className: 'dsh-sa-button dsh-sa-button-ghost',
              'aria-label': t('close'), onClick: props.close,
            }, t('close'))),
          h('div', { className: 'dsh-sa-modal-body' },
            body,
            status.busy ? h('p', { className: 'dsh-sa-note' }, t('loading')) : null),
          loaded.status === 'ready' && loaded.exists !== false && !status.result
            ? h(React.Fragment, null,
              router && confirming ? h('p', { className: 'dsh-sa-hint' }, t('deleteHint')) : null,
              h('div', { className: 'dsh-sa-modal-foot' },
                router
                  ? h('button', {
                    type: 'button', className: 'dsh-sa-button dsh-sa-button-danger',
                    disabled: status.busy, onClick: remove,
                  }, status.busy ? t('deleting') : confirming ? t('deleteConfirm') : t('delete'))
                  : null,
                h('span', { className: 'dsh-sa-spacer' }),
                h('button', { type: 'button', className: 'dsh-sa-button', onClick: props.close }, t('cancel')),
                h('button', {
                  type: 'button', className: 'dsh-sa-button dsh-sa-button-primary',
                  disabled: status.busy, onClick: submit,
                }, status.busy ? t('saving') : router ? t('save') : t('create'))))
            : h('div', { className: 'dsh-sa-modal-foot' },
              h('button', { type: 'button', className: 'dsh-sa-button', onClick: props.close }, t('close')))));
    }

    function RouterGlyph(props) {
      var size = props && typeof props.size === 'number' ? props.size : 16;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('circle', { cx: 12, cy: 5, r: 2.2 }),
        h('circle', { cx: 5, cy: 18, r: 2.2 }),
        h('circle', { cx: 19, cy: 18, r: 2.2 }),
        h('path', { d: 'M10.5 7.1 6.6 15.8M13.5 7.1l3.9 8.7M7.2 18h9.6' }));
    }

    function RouterPage(props) {
      var t = props.t;
      var snap = props.useRouters(function (value) { return value; });
      var tabPair = React.useState('routers');
      var tab = tabPair[0];
      var setTab = tabPair[1];
      React.useEffect(function () { void props.refresh(); }, []);

      var tabs = [
        { id: 'routers', label: t('tabRouters') },
        { id: 'create', label: t('tabCreate') },
        { id: 'bind', label: t('tabBind') },
      ];

      return h('div', { className: 'dsh-sa-page' },
        h(StyleTag, null),
        h('div', { className: 'dsh-sa-page-head' },
          h('button', {
            type: 'button', className: 'dsh-sa-back',
            onClick: function () { if (typeof props.backToSession === 'function') props.backToSession(); },
          },
            h('svg', {
              width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
              stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
              'aria-hidden': 'true', focusable: 'false',
            }, h('path', { d: 'M15 18l-6-6 6-6' })),
            h('span', null, t('backToSession'))),
          h('h2', { className: 'dsh-sa-title' }, t('title'))),
        h('div', { className: 'dsh-sa-tabs', role: 'tablist' },
          tabs.map(function (entry) {
            return h('button', {
              key: entry.id, type: 'button', role: 'tab', className: 'dsh-sa-tab',
              'aria-selected': tab === entry.id ? 'true' : 'false',
              onClick: function () { setTab(entry.id); },
            }, entry.label);
          })),
        h('div', { className: 'dsh-sa-page-body' },
          tab === 'routers'
            ? h('div', { className: 'dsh-sa-section' },
              h('p', { className: 'dsh-sa-intro' }, t('intro')),
              h(RouterList, props))
            : tab === 'create'
              ? h('div', { className: 'dsh-sa-section' },
                h(CreateRouterForm, {
                  t: t, workspaces: snap.workspaces || [], create: props.create,
                  openSession: props.openSession, close: props.close,
                }))
              : h('div', { className: 'dsh-sa-section' },
                h(BindExistingForm, {
                  t: t, sessions: snap.sessions || [], sessionsError: snap.sessionsError || null,
                  createFromSession: props.createFromSession,
                  openSession: props.openSession, close: props.close,
                }))));
    }

    /* ── plugin body ──────────────────────────────────────── */

    var inject = ['slots', 'locale'];

    function apply(ctx) {
      var controller = createController(ctx);
      var t = ctx.locale.bind(NS);

      ctx.effect(function () { return ctx.locale.register(NS, dictionaries); }, 'super-agent-ui: dictionaries');
      if (typeof ctx.inject === 'function') {
        ctx.inject(['layout'], function (layoutCtx) {
          controller.attachLayout(layoutCtx.layout);
        });
      }
      ctx.effect(function () { return function () { controller.dispose(); }; }, 'super-agent-ui: controller');

      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: 'super-agent-routers',
          order: 88,
          label: function () { return t('settingsNav'); },
          locale: NS,
          inject: function () { return controller.face; },
        }, SettingsSection);
      });
      ctx.slots.inject('settings.section.icon', function () {
        return ctx.slots.register({
          name: 'settings.section.icon',
          id: 'super-agent-routers',
          order: 88,
          label: function () { return t('settingsNav'); },
        }, function SuperAgentIcon(props) { return h(RouterGlyph, props); });
      });

      // The main sidebar entry is controlled by the sidebarEntry setting:
      // 'show' always registers the panel, 'hide' never does, 'auto' only
      // while at least one Router exists. The panel and its sidebar row are
      // registered and disposed together so the layout never points at a
      // missing main panel.
      function syncSidebarEntry() {
        var snapshot = controller.store.getSnapshot();
        var visible = sidebarEntryVisible(snapshot.settings, snapshot.routers);
        if (visible) {
          if (controller.sidebarEntries === null) {
            var stopMain = ctx.slots.inject('main', function () {
              return ctx.slots.register({
                name: 'main',
                key: 'super-agent-routers',
                locale: NS,
                inject: function () { return controller.face; },
              }, RouterPage);
            });
            var stopList = ctx.slots.inject('sidebar.panellist', function () {
              return ctx.slots.register({
                name: 'sidebar.panellist',
                id: 'super-agent-routers',
                order: 30,
                locale: NS,
                label: function () { return t('settingsNav'); },
              }, function SuperAgentPanelIcon(props) {
                var size = props && typeof props.size === 'number' ? props.size : 18;
                return h(RouterGlyph, { size: size });
              });
            });
            controller.sidebarEntries = function () { stopMain(); stopList(); };
          }
        } else if (controller.sidebarEntries !== null) {
          var stop = controller.sidebarEntries;
          controller.sidebarEntries = null;
          stop();
        }
      }
      controller.syncSidebarEntry = syncSidebarEntry;
      ctx.effect(function () {
        var unsubscribe = controller.store.subscribe(syncSidebarEntry);
        syncSidebarEntry();
        return function () {
          unsubscribe();
          if (controller.sidebarEntries !== null) {
            controller.sidebarEntries();
            controller.sidebarEntries = null;
          }
        };
      }, 'super-agent-ui: sidebar entry');

      if (typeof ctx.slots !== 'undefined') {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({
            name: 'shell.overlay',
            id: 'super-agent-router-dialog',
            locale: NS,
            inject: function () { return controller.modalFace; },
          }, RouterDialog);
        });
      }

      if (typeof ctx.inject === 'function') {
        ctx.inject(['contextMenus'], function (scope) {
          scope.effect(function () {
            return scope.contextMenus.register({
              id: 'session.super-agent',
              target: 'session',
              order: 420,
              resolve: function (target) {
                return [{
                  id: 'super-agent-router',
                  label: t('menuLabel'),
                  failureLabel: t('menuLoadError'),
                  run: function () { controller.openDialog(target.sessionId); },
                }];
              },
            });
          }, 'super-agent-ui: session menu');
        });
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports._internal = {
      NS: NS,
      ROUTER_ID_PATTERN: ROUTER_ID_PATTERN,
      routerIdError: routerIdError,
      emptyDraft: emptyDraft,
      draftFromRouter: draftFromRouter,
      payloadFromDraft: payloadFromDraft,
      messageOf: messageOf,
      sidebarEntryVisible: sidebarEntryVisible,
      taskStatusKey: taskStatusKey,
      taskStatusLabel: taskStatusLabel,
      RouterCard: RouterCard,
      createController: createController,
      createStore: createStore,
    };

    return exports;
  },
});
