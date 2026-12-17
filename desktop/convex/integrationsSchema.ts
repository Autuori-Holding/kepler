import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { CANVAS } from '../src/shared/canvasAgent';

/** The canvas agent's tables, named for its stored id so a deployment's rows keep their table. */
export const OUTBOX = `${CANVAS}Outbox` as const;
export const LANDED = `${CANVAS}Landed` as const;
export const PEAKS = `${CANVAS}Peaks` as const;

export const provider = v.union(v.literal('google'), v.literal('asana'), v.literal('slack'), v.literal(CANVAS));

/** An MCP agent connection's config, never secret: see McpAgentConfig in adapters/mcpClient.ts. */
export const mcpAgentConfig = v.object({
  kind: v.literal('mcp'),
  url: v.string(),
  label: v.string(),
  tools: v.object({ start: v.string(), send: v.string(), events: v.string(), answer: v.string(), upload: v.string(), mediaUrl: v.string(), sessions: v.optional(v.string()), canvases: v.optional(v.string()) }),
});

/** One connected account. Tokens never leave internal functions. */
export const connectionFields = {
  provider,
  accountId: v.string(),
  /** Email for Google, workspace name for Asana and Slack. */
  label: v.string(),
  status: v.union(v.literal('active'), v.literal('error')),
  error: v.optional(v.string()),
  /** Set with status 'error' when the failure was the sign-in itself (no token, a refused refresh, a 401 or 403), so the apps ask you to reconnect only then. */
  signedOut: v.optional(v.boolean()),
  /** When the last failed sync failed. */
  errorAt: v.optional(v.number()),
  color: v.optional(v.string()),
  accessToken: v.string(),
  refreshToken: v.optional(v.string()),
  expiresAt: v.optional(v.number()),
  scope: v.optional(v.string()),
  /** Provider details: Google { email, timeZone }, Asana { userGid, name, workspaces }, Slack { userId, teamId, users }. */
  meta: v.optional(v.any()),
  /** A removed routing option left this on older rows; nothing reads or writes it now. */
  via: v.optional(v.string()),
  /** An MCP agent's config (adapters/mcp.ts): its endpoint and its tool map. The agent row's is written when the agent connects. */
  agent: v.optional(mcpAgentConfig),
  createdAt: v.number(),
  lastSyncAt: v.optional(v.number()),
};

/** `verifier` is the sign-in's PKCE code verifier, for providers that use it (providers/shared.ts usesPkce). */
export const oauthStateFields = { state: v.string(), provider, createdAt: v.number(), verifier: v.optional(v.string()) };

export const calendarFields = {
  connectionId: v.id('connections'),
  calendarId: v.string(),
  name: v.string(),
  color: v.string(),
  enabled: v.boolean(),
  primary: v.boolean(),
  /** Google's accessRole: 'owner' and 'writer' can change events, 'reader' and 'freeBusyReader' cannot. */
  accessRole: v.optional(v.string()),
  /** Task sessions are mirrored onto this calendar; at most one calendar has it. */
  sessions: v.optional(v.boolean()),
};

export const eventFields = {
  connectionId: v.id('connections'),
  calendarId: v.string(),
  eventId: v.string(),
  title: v.string(),
  start: v.number(),
  end: v.number(),
  allDay: v.boolean(),
  /** Local start day, YYYY-MM-DD. */
  day: v.string(),
  /** Local last day the event touches, inclusive (an all-day event on one day has endDay === day). */
  endDay: v.string(),
  location: v.optional(v.string()),
  url: v.optional(v.string()),
  meetUrl: v.optional(v.string()),
  /** Google status ('confirmed', 'tentative'), or 'declined' when you declined it. */
  status: v.optional(v.string()),
  /** A hash of the event's eventDetails row, so a sync rewrites that row only when its guests, organizer or notes change. */
  detail: v.optional(v.string()),
};

/** One guest on a Google event, as Google listed them; `rsvp` is their answer ('waiting' until they reply). */
export const eventGuest = v.object({
  name: v.optional(v.string()),
  email: v.optional(v.string()),
  rsvp: v.union(v.literal('yes'), v.literal('no'), v.literal('maybe'), v.literal('waiting')),
  organizer: v.optional(v.boolean()),
  self: v.optional(v.boolean()),
  optional: v.optional(v.boolean()),
});

/**
 * What the calendar's hover card shows beyond the block: the notes as plain text, the organizer when it isn't you, the
 * guests (the first EVENT_GUESTS, with `guestCount` when there are more) and the event's own time zone when it isn't the
 * calendar's. Kept off the events table so events:range and the sync's reads stay small; read one row at a time.
 */
export const eventDetailInput = {
  description: v.optional(v.string()),
  organizer: v.optional(v.object({ name: v.optional(v.string()), email: v.optional(v.string()) })),
  guests: v.optional(v.array(eventGuest)),
  guestCount: v.optional(v.number()),
  timeZone: v.optional(v.string()),
};
export const eventDetailFields = { connectionId: v.id('connections'), calendarId: v.string(), eventId: v.string(), ...eventDetailInput };

/** Bookkeeping for edits made in Kepler; never part of what a sync writes. */
export const eventEditFields = {
  /**
   * Set by every Kepler edit. A sync whose fetch began before this leaves the row alone, so a write
   * that is in flight (or just landed) never flickers back to Google's older copy.
   */
  heldUntil: v.optional(v.number()),
  /** Deleted in Kepler; hidden at once and removed from Google when `deleteJob` runs. */
  deleted: v.optional(v.boolean()),
  deleteJob: v.optional(v.id('_scheduled_functions')),
};

export const inboxKind = v.union(v.literal('mention'), v.literal('thread'), v.literal('assigned'), v.literal('comment'), v.literal('completed'), v.literal('dm'), v.literal('reaction'), v.literal('working'), v.literal('ready'), v.literal('question'), v.literal('failed'));

/**
 * An image attached to an inbox item, copied into Convex storage (Slack's own URLs need the user's token). The apps get
 * a signed, expiring link to it; `url`, a permanent storage URL, is only on rows stored before that and is never sent.
 */
export const inboxImage = v.object({ fileId: v.string(), src: v.optional(v.string()), storageId: v.id('_storage'), url: v.optional(v.string()), width: v.optional(v.number()), height: v.optional(v.number()) });

export const canvasOutput = v.object({ fileId: v.string(), kind: v.union(v.literal('image'), v.literal('video'), v.literal('audio')), name: v.string(), bytes: v.optional(v.number()), width: v.optional(v.number()), height: v.optional(v.number()), durationSeconds: v.optional(v.number()) });
/** A file you attached to an agent turn, from the turn's `user` event, signed with that event's id. */
export const canvasAttachment = v.object({ eventId: v.string(), fileId: v.string(), kind: v.union(v.literal('image'), v.literal('video'), v.literal('audio')), name: v.string(), mimeType: v.optional(v.string()) });
export const canvasQuestion = v.object({
  itemId: v.string(),
  questions: v.array(v.object({ id: v.string(), header: v.optional(v.string()), question: v.string(), options: v.optional(v.array(v.object({ label: v.string(), description: v.optional(v.string()) }))), isSecret: v.optional(v.boolean()), isOther: v.optional(v.boolean()) })),
});
export const canvasFields = v.object({
  eventId: v.string(),
  canvasId: v.string(),
  chatId: v.string(),
  turnId: v.string(),
  sessionId: v.optional(v.string()),
  outputs: v.array(canvasOutput),
  /** The files you sent that started this turn (the agent's `user` events), so they show again once this device's copy is gone. */
  attachments: v.optional(v.array(canvasAttachment)),
  question: v.optional(canvasQuestion),
  answeredAt: v.optional(v.number()),
  /** When the turn started, so a finished turn can say how long the agent worked. */
  startedAt: v.optional(v.number()),
  /** What you answered from Kepler, shown read-only once sent (secret answers are never kept). */
  answers: v.optional(v.record(v.string(), v.array(v.string()))),
  /** When the agent's session ended under a turn that never got its terminal event, and why (the agent's state_reason). */
  endedAt: v.optional(v.number()),
  endReason: v.optional(v.string()),
  /** When sync last saw this working turn's session running in the agent (canvasSessions), so a turn nothing confirms goes stale. */
  liveAt: v.optional(v.number()),
  /** A chat Kepler started (canvasStart.ts): this row carries your brief and shows Working… until the agent's first event for the chat arrives (reconciledAt). */
  start: v.optional(v.object({ requestId: v.string(), reconciledAt: v.optional(v.number()) })),
});
/** What one sync tells the agent chats' queues (providers/canvas.ts QueueOp). */
export const queueOp = v.union(
  v.object({ kind: v.literal('queued'), canvasId: v.string(), chatId: v.string(), requestId: v.string(), text: v.string(), files: v.array(canvasAttachment), at: v.number() }),
  v.object({ kind: v.literal('start'), canvasId: v.string(), chatId: v.string(), turnId: v.string(), at: v.number() }),
);
/** A comment on an item; an Asana one carries its story `gid`, and `mine` when you wrote it, so you can edit or delete it. */
export const inboxComment = v.object({
  gid: v.optional(v.string()),
  author: v.string(),
  authorAvatar: v.optional(v.string()),
  text: v.string(),
  createdAt: v.number(),
  mine: v.optional(v.boolean()),
  edited: v.optional(v.boolean()),
  /** The agent: the send's requestId, so the agent's queued event for it and Kepler's own copy are one message. */
  requestId: v.optional(v.string()),
  /** The agent: accepted behind a running turn and not started yet (providers/canvas.ts applyQueue). */
  queued: v.optional(v.boolean()),
  /** The agent: the turn a queued message started, so it shows above that turn. */
  ranTurn: v.optional(v.string()),
  /** The agent: the files a queued message carried, from its `user` event. */
  files: v.optional(v.array(canvasAttachment)),
});
/** One emoji on your message or comment and who (other than you) reacted with it; `image` is a custom Slack emoji. Asana likes are "+1". */
export const inboxReaction = v.object({ name: v.string(), image: v.optional(v.string()), by: v.array(v.object({ name: v.string(), avatar: v.optional(v.string()) })) });

export const inboxFields = {
  provider,
  connectionId: v.id('connections'),
  externalId: v.string(),
  kind: inboxKind,
  title: v.string(),
  body: v.string(),
  author: v.string(),
  authorAvatar: v.optional(v.string()),
  context: v.string(),
  url: v.string(),
  createdAt: v.number(),
  read: v.boolean(),
  archived: v.boolean(),
  taskId: v.optional(v.string()),
  images: v.optional(v.array(inboxImage)),
  /** Asana: the task's due date (YYYY-MM-DD) or time (ISO), its section, and its latest comments. */
  due: v.optional(v.string()),
  section: v.optional(v.string()),
  comments: v.optional(v.array(inboxComment)),
  /** A 'reaction' item: the reactions others left on your message or comment. */
  reactions: v.optional(v.array(inboxReaction)),
  /** Slack: the newest thread message the user has seen, so later ones show as new. */
  threadSeen: v.optional(v.string()),
  /** Slack: the newest reply by someone else in the item's thread, which brings the item back as unread. */
  latest: v.optional(v.object({ ts: v.string(), author: v.string(), authorAvatar: v.optional(v.string()), text: v.string() })),
  /** The agent: the turn this item follows, its saved outputs (ids only; media is fetched as signed URLs on demand) and its question. */
  [CANVAS]: v.optional(canvasFields),
  /** The arrival (createdAt) a phone push was sent for, so each arrival is pushed once. */
  notifiedAt: v.optional(v.number()),
  /** When you pinned it; pinned items sit on top until you unpin or archive them. An agent chat pins every turn. */
  pinnedAt: v.optional(v.number()),
  /** The agent: when you last brought the chat back from Archived, so it stays a full window before clearing again. */
  keptAt: v.optional(v.number()),
  /** In Later until then (inbox.ts snooze): out of the Inbox, read, and back on top unread when it comes due or something new arrives. */
  snoozedUntil: v.optional(v.number()),
  /** When you archived it, so Archived lists the most recent first; items archived before this existed have none and come last. */
  archivedAt: v.optional(v.number()),
};

/** A file going with an agent reply: its upload_create id, and what the composer knew of it so Edit can put it back. */
export const canvasSendFile = v.object({ uploadId: v.string(), name: v.optional(v.string()), type: v.optional(v.string()), bytes: v.optional(v.number()) });

/**
 * An agent reply on its way (inbox.ts sendCanvas): saved before it's sent, so a send to a waking workspace is retried
 * under the same requestId and every device draws it as yours until it lands. Only agent chats use it, never Slack or DMs.
 * `since` starts the retry window (SEND_WINDOW), `attempt` numbers the scheduled try that may change it, and `dueAt` is
 * when that try was due, so the sync can tell one that never ran. A row leaves once the send lands.
 */
export const canvasSendFields = {
  itemId: v.id('inbox'),
  connectionId: v.id('connections'),
  canvasId: v.string(),
  chatId: v.string(),
  requestId: v.string(),
  text: v.string(),
  files: v.optional(v.array(canvasSendFile)),
  state: v.union(v.literal('sending'), v.literal('failed')),
  error: v.optional(v.string()),
  code: v.optional(v.string()),
  createdAt: v.number(),
  since: v.number(),
  attempt: v.number(),
  dueAt: v.number(),
};

/** A Captain as Capy last listed it (see src/shared/captains.ts), kept so both apps read it live. */
/** Kepler's word on one thread's needs-you (the askStates table). */
/** What GitHub last said about one pull request behind a ship card (pulls.ts): `key` is pullKey's owner/name#number. */
export const pullStateFields = v.object({
  key: v.string(),
  state: v.union(v.literal('open'), v.literal('merged'), v.literal('landed'), v.literal('closed'), v.literal('unreadable')),
  base: v.optional(v.string()),
  commit: v.optional(v.string()),
  at: v.optional(v.number()),
  checkedAt: v.number(),
});

export const askStateFields = v.object({
  threadId: v.string(),
  captainId: v.optional(v.string()),
  anchor: v.string(),
  state: v.union(v.literal('open'), v.literal('you'), v.literal('relayed'), v.literal('kept'), v.literal('final'), v.literal('closed')),
  via: v.optional(v.string()),
  seenAt: v.number(),
  /** Capy's wording of the ask when Kepler pinned it to `anchor`; a new wording is a new ask. */
  text: v.optional(v.string()),
  /** No row of the thread's own raised the ask: Capy brought it up from the Captain's crew (or it's older than the page read). */
  surfaced: v.optional(v.boolean()),
  /** For a surfaced ask: a crew thread held an ask while it was open, so it closes once none does. */
  fromCrew: v.optional(v.boolean()),
  /** You opened the chat since this ask came in: it leaves the counters until the thread asks something new. */
  acked: v.optional(v.boolean()),
});

export const captainFields = v.object({
  id: v.string(),
  name: v.string(),
  color: v.string(),
  avatar: v.union(v.object({ image: v.string() }), v.object({ emoji: v.string() })),
  status: v.union(v.literal('working'), v.literal('waiting'), v.literal('idle'), v.literal('failed'), v.literal('archived')),
  needsYou: v.boolean(),
  crewNeedsYou: v.number(),
  crewCount: v.number(),
  unread: v.boolean(),
  lastActivityAt: v.number(),
  queued: v.optional(v.boolean()),
  /** The old newest-message line, no longer written; kept so rows stored before it went validate until they're rewritten. */
  line: v.optional(v.string()),
  lineAt: v.optional(v.number()),
});

/** Spread into defineSchema in schema.ts. */
/**
 * An agent you connect in Settings → Agents. Capy connects with a key sealed by tokens.ts; a Capy row with no secret is
 * one you disconnected.
 * The kinds 'acp' (Claude Code and Codex), 'http' (custom agents) and 'cursor', and the local, remote and cursor fields,
 * are kept only so rows made before Kepler stopped connecting them still validate. Nothing writes or lists them.
 */
export const agentConnectionFields = {
  kind: v.union(v.literal('capy'), v.literal('acp'), v.literal('http'), v.literal('cursor')),
  label: v.string(),
  secret: v.optional(v.string()),
  local: v.optional(v.object({ agent: v.union(v.literal('claude'), v.literal('codex')), cwd: v.optional(v.string()) })),
  remote: v.optional(v.object({ url: v.string() })),
  cursor: v.optional(v.object({ repo: v.optional(v.string()), ref: v.optional(v.string()) })),
  /**
   * Capy only, and only when set in Settings → Agents → Capy → Advanced: a Capy server other than Capy's own
   * (src/shared/capyServer.ts). Absent on every connection made without it, which talks to Capy's own as it always has.
   */
  server: v.optional(v.object({ web: v.string(), api: v.string() })),
  status: v.union(v.literal('active'), v.literal('error')),
  error: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
};

/**
 * One thread of any agent: a Capy Captain, a crew thread in flight under its Captain (`parentId`), and later an
 * MCP agent's chat. Mirrored from the old tables by agentTables.ts until the apps read it.
 */
/** A reasoning effort as Capy names it (REASONING_MODES in src/shared/capyModels.ts). */
export const reasoningMode = v.union(v.literal('none'), v.literal('instant'), v.literal('minimal'), v.literal('low'), v.literal('medium'), v.literal('high'), v.literal('xhigh'), v.literal('max'));

/** A model pick in the shape Capy's API takes (ModelSelection; src/shared/capyModels.ts). */
export const modelChoice = v.object({
  modelId: v.string(),
  reasoningMode: v.optional(reasoningMode),
  modes: v.optional(v.object({ fast: v.optional(v.boolean()), pro: v.optional(v.boolean()), ultrafast: v.optional(v.boolean()) })),
});

/** One of the new agents panel's defaults: `workspace` or `agent:<captain id>` with a model, or `project` with the Capy project new chats and agents go in. */
export const agentDefaultFields = { key: v.string(), model: v.optional(modelChoice), projectId: v.optional(v.string()), at: v.number() };

export const agentThreadFields = v.object({
  connectionId: v.string(),
  /** 'acp', 'http' and 'cursor' are kept only for existing rows (see agentConnectionFields); no list reads them. */
  kind: v.union(v.literal('capy'), v.literal('mcp'), v.literal('acp'), v.literal('http'), v.literal('cursor')),
  externalId: v.string(),
  parentId: v.optional(v.string()),
  title: v.string(),
  status: captainFields.fields.status,
  needsYou: v.boolean(),
  unread: v.boolean(),
  lastActivityAt: v.number(),
  avatar: v.optional(captainFields.fields.avatar),
  color: v.optional(v.string()),
  crewCount: v.optional(v.number()),
  crewNeedsYou: v.optional(v.number()),
  cleared: v.optional(v.boolean()),
  pinnedAt: v.optional(v.number()),
  answered: v.optional(v.union(v.literal('you'), v.literal('relayed'), v.literal('closed'))),
  answeredVia: v.optional(v.string()),
  /** A Captain whose open ask you've seen in its chat: it leaves the counters (Captain.seen). */
  seen: v.optional(v.boolean()),
  /** A crew thread's brief in one line, once read. */
  summary: v.optional(v.string()),
  /** A crew thread that waits only to start, queued behind other work. */
  queued: v.optional(v.boolean()),
  /** What a crew thread resting on its own wake waits on, once read ("Waiting for the debug render to finish"). */
  reason: v.optional(v.string()),
  /** sessionId, followFrom, activity and archivedAt are kept only for the rows of the kinds Kepler no longer connects. */
  sessionId: v.optional(v.string()),
  followFrom: v.optional(v.number()),
  activity: v.optional(v.string()),
  archivedAt: v.optional(v.number()),
});

/** One work item an agent tracks for you (Capy issues today), which In flight lists. */
export const agentWorkItemFields = v.object({
  connectionId: v.string(),
  externalId: v.string(),
  code: v.string(),
  title: v.string(),
  state: v.string(),
  at: v.number(),
  description: v.optional(v.string()),
});

/** One message in an agent thread (`threadId` is the thread's externalId): what you sent, or one of the agent's turns. */
export const agentEventFields = v.object({
  connectionId: v.string(),
  threadId: v.string(),
  externalId: v.string(),
  role: v.union(v.literal('user'), v.literal('agent')),
  kind: v.optional(inboxKind),
  text: v.string(),
  at: v.number(),
  queued: v.optional(v.boolean()),
  outputs: v.optional(v.array(canvasOutput)),
  question: v.optional(canvasQuestion),
});

/** A message you sent an agent that hasn't landed yet: on its way, or Not sent. `clientKey` makes a resend land once. */
export const agentOutboxFields = v.object({
  connectionId: v.string(),
  threadId: v.string(),
  clientKey: v.string(),
  text: v.string(),
  state: v.union(v.literal('sending'), v.literal('failed')),
  attempts: v.number(),
  error: v.optional(v.string()),
  at: v.number(),
  /** answer and by are kept only for the outbox rows of the kinds Kepler no longer connects. */
  answer: v.optional(v.object({ itemId: v.string(), option: v.string() })),
  by: v.optional(v.id('authSessions')),
});

export const integrationTables = {
  agentConnections: defineTable(agentConnectionFields).index('by_kind', ['kind']),
  agentThreads: defineTable(agentThreadFields.fields).index('by_external', ['connectionId', 'externalId']).index('by_parent', ['connectionId', 'parentId']),
  agentWorkItems: defineTable(agentWorkItemFields.fields).index('by_external', ['connectionId', 'externalId']),
  agentEvents: defineTable(agentEventFields.fields).index('by_thread', ['connectionId', 'threadId', 'externalId']),
  agentOutbox: defineTable(agentOutboxFields.fields).index('by_connection', ['connectionId', 'clientKey']),
  connections: defineTable(connectionFields).index('by_provider', ['provider', 'accountId']),
  oauthStates: defineTable(oauthStateFields).index('by_state', ['state']),
  calendars: defineTable(calendarFields).index('by_connection', ['connectionId']),
  [OUTBOX]: defineTable(canvasSendFields).index('by_request', ['requestId']).index('by_connection', ['connectionId']),
  /**
   * Every agent reply that landed, by requestId, so the same requestId never goes to the agent twice however old its chat or
   * however its turn rows change. A row is about 100 bytes and is kept for good, so the dedupe has no time window.
   */
  [LANDED]: defineTable({ requestId: v.string(), at: v.number() }).index('by_request', ['requestId']),
  events: defineTable({ ...eventFields, ...eventEditFields })
    .index('by_connection', ['connectionId', 'calendarId'])
    .index('by_day', ['day'])
    .index('by_event', ['connectionId', 'eventId']),
  /** Guests, organizer and notes for one event (see eventDetailInput); written by the sync when the event's `detail` hash changes. */
  eventDetails: defineTable(eventDetailFields).index('by_event', ['connectionId', 'calendarId', 'eventId']),
  inbox: defineTable(inboxFields)
    .index('by_external', ['provider', 'externalId'])
    .index('by_created', ['createdAt'])
    .index('by_unread', ['archived', 'read', 'createdAt'])
    .index('by_connection', ['connectionId', 'createdAt'])
    .index('by_chat', ['connectionId', `${CANVAS}.canvasId` as const, `${CANVAS}.chatId` as const])
    .index('by_archived', ['archived', 'provider', 'archivedAt'])
    .index('by_snoozed', ['snoozedUntil']),
  /** Capy Captains you cleared from Agents; one comes back once it needs you. */
  /**
   * Capy threads that message your Captains, so their messages can say who sent them: the title, and when the sender
   * is a Captain, its colour and avatar. `faced` marks a row whose face was looked up, so it's asked for only once.
   */
  capyThreads: defineTable({ threadId: v.string(), title: v.string(), color: v.optional(v.string()), avatar: v.optional(captainFields.fields.avatar), faced: v.optional(v.boolean()) }).index('by_thread', ['threadId']),
  /** An agent audio output's waveform, worked out once per file; empty when the file isn't a WAV it can read. */
  [PEAKS]: defineTable({ fileId: v.string(), peaks: v.array(v.number()) }).index('by_file', ['fileId']),
  /**
   * A busy Captain's recent history (capy.ts walk): the rows its chat draws, contiguous from `bottom` (where older
   * history continues, null at its start) up to `top` (the newest message id when it was read). A view pages back
   * again only once its newest page no longer reaches `top`.
   */
  captainHistory: defineTable({ captainId: v.string(), top: v.string(), bottom: v.union(v.string(), v.null()), items: v.array(v.any()) }).index('by_captain', ['captainId']),
  /** Where the pull requests behind ship cards stand on GitHub (pulls.ts), so a chat read asks again only when one is due. */
  pullStates: defineTable(pullStateFields.fields).index('by_key', ['key']),
  clearedCaptains: defineTable({ captainId: v.string(), at: v.number(), needs: v.optional(v.boolean()), crew: v.optional(v.number()) }).index('by_captain', ['captainId']),
  /**
   * Kepler's own word on a needs-you Capy still holds open, one row per Captain or crew thread (`captainId` is set for a
   * crew thread). `anchor` is the ask it holds for (askAnchor), checked against the thread as of `seenAt` (its
   * lastActivityAt then). `you`: you marked it answered. `relayed`: an agent relayed your answer (from `via`) and the
   * Captain finished a turn since. `kept`: you said it still needs you, so the relayed rule leaves it. `open`: checked,
   * still waiting. A row goes once the thread stops waiting, and stops counting once its ask changes.
   */
  askStates: defineTable(askStateFields.fields).index('by_thread', ['threadId']),
  /** Capy Captains you pinned in Agents (Kepler only), so they sit on top on every device; clearing one unpins it. */
  pinnedCaptains: defineTable({ captainId: v.string(), at: v.number() }).index('by_captain', ['captainId']),
  /** Unused since the Open asks tray went: cards dismissed from it with its ×, by message id and card key. Kept, not dropped. */
  dismissedCards: defineTable({ captainId: v.string(), card: v.string(), at: v.number() }).index('by_captain', ['captainId']),
  /** Your Captains as Capy last listed them; every app's refresh and a cron keep it current. */
  captains: defineTable(captainFields.fields).index('by_captain', ['id']),
  /** New agents panel: the workspace's default model, each agent's (agent:<captain id>), and the Capy project new chats and agents go in (convex/capyModels.ts). */
  agentDefaults: defineTable(agentDefaultFields).index('by_key', ['key']),
  /**
   * New agents panel: the Capy threads Kepler started as chats (convex/capyChats.ts), as Capy last said they were. `line` is
   * the newest message, read when the chat moved on (`lineAt`); `captainId` is set once the chat became an agent's crew.
   * `archived` is Capy's own archive; `archivedAt` is when you archived it in Kepler (Capy is untouched), until it moves on.
   */
  capyChats: defineTable({ id: v.string(), title: v.string(), status: v.string(), needsYou: v.boolean(), unread: v.boolean(), lastActivityAt: v.number(), createdAt: v.number(), line: v.optional(v.string()), lineAt: v.optional(v.number()), captainId: v.optional(v.string()), archived: v.optional(v.boolean()), pinnedAt: v.optional(v.number()), archivedAt: v.optional(v.number()) }).index('by_thread', ['id']),
  /**
   * Your Captains' crew threads in flight (working, queued, or waiting on their own wake for up to WAIT_SHOWN), as an open
   * In flight panel last read them; `summary` is the thread's brief in one line, read once (`briefAt` is when it was last
   * asked for). A thread resting on its wake has what it waits on in `reason`, read once per park (`reasonAt`, the `at` it was asked for).
   */
  crewFlight: defineTable({ id: v.string(), captainId: v.string(), title: v.string(), status: v.union(v.literal('working'), v.literal('waiting')), at: v.number(), summary: v.optional(v.string()), briefAt: v.optional(v.number()), queued: v.optional(v.boolean()), reason: v.optional(v.string()), reasonAt: v.optional(v.number()) }).index('by_thread', ['id']),
  /**
   * The Capy issues assigned to you that are still open, for In flight's Your tasks, as an open panel last read them. `at` is
   * Capy's updatedAt; `description` is read on its own (the list leaves it out) and `readAt` is the `at` it was read for, so
   * an issue is read again only once it changes. `askedAt` is when it was last asked for.
   */
  /**
   * The open Capy issues assigned to one of your Captains or to a thread in its crew, in a state In flight lists for a
   * crew (crewListed), filed under that Captain (`captainId`) with the crew threads they're assigned to (`threads`), as an
   * open panel last read them. `at` is Capy's updatedAt.
   */
  crewIssues: defineTable({ id: v.string(), code: v.string(), title: v.string(), state: v.string(), at: v.number(), captainId: v.string(), threads: v.array(v.string()), prOpen: v.optional(v.boolean()), parent: v.optional(v.string()) }).index('by_issue', ['id']),
  /**
   * In flight rows you cleared that aren't Capy issues (a crew thread or an agent chat, by row key), as they were when
   * you did: `at` (the row's since) and `status`. The row stays hidden until it moves on (shared/inFlight.ts hiddenRow).
   */
  flightHides: defineTable({ row: v.string(), at: v.number(), status: v.string(), hiddenAt: v.number() }).index('by_row', ['row']),
  capyIssues: defineTable({ id: v.string(), code: v.string(), title: v.string(), state: v.string(), at: v.number(), description: v.optional(v.string()), readAt: v.optional(v.number()), askedAt: v.optional(v.number()) }).index('by_issue', ['id']),
  /** One row: your Capy user (`me`, the key's own) and name, and the organization's issue states, for Your tasks' header and status menu; reread every 30 minutes. */
  /**
   * Your recent In flight moves, one row per issue: the version Capy answered (`at`, its updatedAt) and when Kepler wrote
   * it (`writtenAt`). A refresh that read Capy before a move leaves that issue alone (storeIssues); kept MOVE_KEPT.
   */
  capyIssueMoves: defineTable({ id: v.string(), at: v.number(), writtenAt: v.number() }).index('by_issue', ['id']),
  capyIssueMeta: defineTable({ me: v.optional(v.string()), name: v.optional(v.string()), states: v.array(v.object({ id: v.string(), name: v.string(), type: v.union(v.literal('open'), v.literal('closed')), isDefault: v.boolean() })), at: v.number() }),
  /**
   * What Capy itself says about each issue In flight lists, beside the state an agent last wrote (reconcile.ts): its
   * pull requests (`prs`, and `pr` for all of them, shared/inFlight.ts prState), the threads on it other than Captains
   * (`threads`), whether they're all archived (`ended`) or at rest (`rest`), the issue version read (`at`) and when (`readAt`).
   */
  issueTruth: defineTable({ id: v.string(), code: v.string(), pr: v.optional(v.union(v.literal('open'), v.literal('merged'), v.literal('closed'))), prs: v.array(v.object({ repo: v.string(), number: v.number(), state: v.string() })), threads: v.array(v.string()), ended: v.optional(v.boolean()), rest: v.optional(v.boolean()), at: v.number(), readAt: v.number() }).index('by_issue', ['id']),
  /**
   * What the In flight check decided about an issue it found finished (reconcile.ts): the state it was in (`from`), the
   * one it moved or would move it to (`to`), why, whether it was a dry run, and what happened. Kept 30 days.
   */
  reconcileLog: defineTable({ at: v.number(), issueId: v.string(), code: v.string(), from: v.string(), to: v.string(), reason: v.string(), mode: v.union(v.literal('dry'), v.literal('on')), outcome: v.string() }).index('by_issue', ['issueId']).index('by_at', ['at']),
  /** Settings both apps share, by name: `clearChats` (how long a finished chat you've read stays in Agents). */
  prefs: defineTable({ name: v.string(), value: v.string() }).index('by_name', ['name']),
  /**
   * One row: when a Kepler app last said it was in the foreground (`at`), and when one last said it was open at all
   * (`openAt`; a hidden Mac says so every few minutes). Together with pushTokens they set how often everything syncs
   * (presence.ts).
   */
  presence: defineTable({ at: v.number(), openAt: v.optional(v.number()) }),
  /**
   * Each connection's chain of syncs (integrations.ts scheduleTick): the waiting job. Kept off the connection, since
   * every write there reruns integrations:list on every open app.
   */
  syncTicks: defineTable({
    connectionId: v.id('connections'),
    job: v.optional(v.id('_scheduled_functions')),
    /** A removed routing option left this on older rows; nothing reads or writes it now. */
    bucket: v.optional(v.object({ tokens: v.number(), at: v.number() })),
    /** A removed routing option left this on older rows; nothing reads or writes it now. */
    searchTurn: v.optional(v.number()),
  }).index('by_connection', ['connectionId']),
  /**
   * Phones to push to: Expo push tokens, and the badge and handled notifications each was last sent. Each is bound to
   * the session that registered it (push.ts) and dropped when that session ends. keyTag is left over from the retired
   * access key: push.ts deletes every row without a session, and the field can go once no row has it.
   */
  pushTokens: defineTable({
    token: v.string(),
    createdAt: v.number(),
    badge: v.optional(v.number()),
    handled: v.optional(v.string()),
    pausedUntil: v.optional(v.number()),
    /** Notifications turned off on this phone (Settings › Notifications); its badge keeps updating. */
    off: v.optional(v.boolean()),
    sessionId: v.optional(v.id('authSessions')),
    keyTag: v.optional(v.string()),
    name: v.optional(v.string()),
    /** The phone's own language (src/shared/i18n), which its pushes use while the Language setting is System. */
    language: v.optional(v.string()),
  })
    .index('by_token', ['token'])
    .index('by_session', ['sessionId']),
};
