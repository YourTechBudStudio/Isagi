-- OpenCode 2.4.2 store fixture: DDL from b-identity-store/store-schema.sql; rows from b-identity-store/runs/nav
-- store-2-undo-staged.json (redacted, long text trimmed). Built by scratch/story/verification/fixtures/store-sql.py.

CREATE TABLE `session_v2` (
  `id` text PRIMARY KEY,
  `project_id` text NOT NULL,
  `workspace_id` text,
  `parent_id` text,
  `fork_session_id` text,
  `fork_boundary` text,
  `slug` text NOT NULL,
  `directory` text NOT NULL,
  `path` text,
  `title` text,
  `version` text NOT NULL,
  `share_url` text,
  `summary_additions` integer,
  `summary_deletions` integer,
  `summary_files` integer,
  `summary_diffs` text,
  `metadata` text,
  `cost` real DEFAULT 0 NOT NULL,
  `tokens_input` integer DEFAULT 0 NOT NULL,
  `tokens_output` integer DEFAULT 0 NOT NULL,
  `tokens_reasoning` integer DEFAULT 0 NOT NULL,
  `tokens_cache_read` integer DEFAULT 0 NOT NULL,
  `tokens_cache_write` integer DEFAULT 0 NOT NULL,
  `revert` text,
  `permission` text,
  `agent` text,
  `model` text,
  `time_created` integer NOT NULL,
  `time_updated` integer NOT NULL,
  `time_busy` integer,
  `time_idle` integer,
  `time_viewed` integer,
  `idle_outcome` text,
  `time_compacting` integer,
  `time_archived` integer,
  `time_suspended` integer,
  `resume_attempts` integer DEFAULT 0 NOT NULL
  );

CREATE INDEX `session_v2_parent_idx` ON `session_v2` (`parent_id`);

CREATE INDEX `session_v2_project_idx` ON `session_v2` (`project_id`);

CREATE INDEX `session_v2_time_suspended_idx` ON `session_v2` (`time_suspended`) WHERE "session_v2"."time_suspended" is not null;

CREATE INDEX `session_v2_workspace_idx` ON `session_v2` (`workspace_id`);

CREATE TABLE `session_message` (
  `id` text PRIMARY KEY,
  `session_id` text NOT NULL,
  `type` text NOT NULL,
  `seq` integer NOT NULL,
  `time_created` integer NOT NULL,
  `time_updated` integer NOT NULL,
  `data` text NOT NULL,
  CONSTRAINT `fk_session_message_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
  );

CREATE UNIQUE INDEX `session_message_session_seq_idx` ON `session_message` (`session_id`,`seq`);

CREATE INDEX `session_message_session_time_created_id_idx` ON `session_message` (`session_id`,`time_created`,`id`);

CREATE INDEX `session_message_session_type_seq_idx` ON `session_message` (`session_id`,`type`,`seq`);

CREATE INDEX `session_message_time_created_idx` ON `session_message` (`time_created`);

CREATE TABLE `session_part` (
  `message_id` text NOT NULL,
  `session_id` text NOT NULL,
  `ordinal` integer NOT NULL,
  `type` text NOT NULL,
  `call_id` text,
  `time_created` integer NOT NULL,
  `time_updated` integer NOT NULL,
  `data` text NOT NULL,
  CONSTRAINT `session_part_pk` PRIMARY KEY(`message_id`, `ordinal`),
  CONSTRAINT `fk_session_part_message_id_session_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `session_message`(`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_session_part_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
  );

CREATE INDEX `session_part_session_message_idx` ON `session_part` (`session_id`,`message_id`,`ordinal`);

INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, revert, agent, model, time_created, time_updated) VALUES ('ses_dd1522c91ffePvE3Vpua7cvFBH', 'fc576798868d4279faee62f9a61cb72ae920dc86', NULL, 'clever-rocket', '<CAPTURE_SANDBOX>/iso/a/repo', 'PONG-only reply', '2.4.2', NULL, 'build', '{"id":"deepseek-v4.1-flash-free","providerID":"opencode"}', 1796079473524, 1796079510627);
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eadd370001uULI8VlewDsdxQ', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 4, 1796079473567, 1796079473568, '{"time":{"created":1796079473567},"text":"Reply with exactly the single word PONG and nothing else.","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eadd3a9001LhrKpRcXJC98jV', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 5, 1796079473578, 1796079474898, '{"time":{"created":1796079473578,"firstToken":1796079474858,"streamed":1796079474887,"completed":1796079474897},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":3703,"output":4,"reasoning":0,"cache":{"read":3072,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eadd8d3001lYRmYRKTont5cV', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 11, 1796079474899, 1796079474900, '{"time":{"created":1796079474899},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaddfe00015byFsj1y7K07Jj', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 16, 1796079476713, 1796079476713, '{"time":{"created":1796079476713},"text":"Use the read tool to read the file notes.txt, then reply with only its second line.","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaddfeb001nWVbZhmqOgrWv7', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 17, 1796079476716, 1796079477900, '{"time":{"created":1796079476716,"firstToken":1796079477871,"streamed":1796079477882,"completed":1796079477899},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":145,"output":39,"reasoning":0,"cache":{"read":6656,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eade492001pa147VFWqaYY4K', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 25, 1796079477907, 1796079480043, '{"time":{"created":1796079477907,"firstToken":1796079479922,"streamed":1796079480032,"completed":1796079480042},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":89,"output":3,"reasoning":0,"cache":{"read":6784,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eadeced0015KggH7w80HaMg4', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 31, 1796079480045, 1796079480045, '{"time":{"created":1796079480045},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eadf3fa0014jadTwRaFxB5gt', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 34, 1796079481863, 1796079481863, '{"time":{"created":1796079481863},"text":"Call the subagent tool exactly once: agent \"general\", description \"probe child\", prompt \"Reply with exactly the word CHILDDONE and nothing else.\" After launching it, end your response immediately with the single word LAUNCHED. When its back…[+64]","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eadf409001cet2yTvlp64mKE', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 35, 1796079481868, 1796079485008, '{"time":{"created":1796079481868,"firstToken":1796079483977,"streamed":1796079484985,"completed":1796079485007},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":163,"output":85,"reasoning":18,"cache":{"read":6784,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae00540013dehqoIYcwVSM7', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 45, 1796079485013, 1796079485710, '{"time":{"created":1796079485013,"firstToken":1796079485681,"streamed":1796079485692,"completed":1796079485709},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":140,"output":6,"reasoning":0,"cache":{"read":7040,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae0310001ZZg5T2dvnr9Tvu', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 51, 1796079485712, 1796079485712, '{"time":{"created":1796079485712},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae003e002vSvZSK9sjUTIFV', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'synthetic', 54, 1796079486056, 1796079486056, '{"metadata":{"source":"subagent","childID":"ses_dd151ffc4ffewPTevDdHdMIi1K","agent":"General","state":"completed"},"time":{"created":1796079486056},"text":"<background-result kind=\"subagent\" sessionID=\"ses_dd151ffc4ffewPTevDdHdMIi1K\" state=\"completed\" description=\"probe child\">\nCHILDDONE\n</background-result>","description":"probe child"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae046a00175gE2H4125cyny', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 55, 1796079486060, 1796079486852, '{"time":{"created":1796079486060,"firstToken":1796079486836,"streamed":1796079486843,"completed":1796079486852},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":71,"output":6,"reasoning":0,"cache":{"read":7168,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae0786001VnNm3Omj30ztj3', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 61, 1796079486854, 1796079486854, '{"time":{"created":1796079486854},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae221b0014XYtwP6anWqybw', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 64, 1796079493670, 1796079493670, '{"time":{"created":1796079493670},"text":"/undo ","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae2228001D3ifUzI7eqgSNM', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 65, 1796079493674, 1796079497464, '{"time":{"created":1796079493674,"firstToken":1796079495351,"streamed":1796079497448,"completed":1796079497464},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":83,"output":120,"reasoning":112,"cache":{"read":7168,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae30fb001KqvABozI0mvkpd', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 73, 1796079497467, 1796079497468, '{"time":{"created":1796079497467},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae32bd001Zoo7TIWsih3ZKT', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 76, 1796079497928, 1796079497929, '{"time":{"created":1796079497928},"text":"Reply with exactly the word AFTERUNDO and nothing else.","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae32cb001hybPDq7q3hxc2p', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 77, 1796079497933, 1796079499295, '{"time":{"created":1796079497933,"firstToken":1796079499265,"streamed":1796079499286,"completed":1796079499295},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":74,"output":6,"reasoning":0,"cache":{"read":7424,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae3821001IwN5Ysf4F39Odp', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 83, 1796079499297, 1796079499298, '{"time":{"created":1796079499297},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae3f2b0014h6LEq4AzzsFu4', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 86, 1796079501111, 1796079501111, '{"time":{"created":1796079501111},"text":"/new ","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae3f39001mO149oX8RSwrw6', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 88, 1796079501115, 1796079508728, '{"time":{"created":1796079501115,"firstToken":1796079507260,"streamed":1796079508713,"completed":1796079508728},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":85,"output":59,"reasoning":114,"cache":{"read":7424,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae4fc9001TOMib9WJ6NWpjK', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'user', 96, 1796079508733, 1796079508733, '{"time":{"created":1796079508733},"text":"Count from 1 to 40, one number per line, then reply DONE.","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae5d00001wWJ0xQGPTHjipE', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'assistant', 97, 1796079508738, 1796079510627, '{"time":{"created":1796079508738,"firstToken":1796079509950,"streamed":1796079510607,"completed":1796079510627},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":23,"output":84,"reasoning":19,"cache":{"read":7680,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae6467001UMXi1g5Ub613vj', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'idle', 105, 1796079510631, 1796079510631, '{"time":{"created":1796079510631},"outcome":"succeeded"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eadd3a9001LhrKpRcXJC98jV', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'text', NULL, 1796079474861, 1796079474883, '{"type":"text","text":"PONG"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eaddfeb001nWVbZhmqOgrWv7', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'tool', 'call-6213007b-810d-44db-9254-5f2d7313dc71', 1796079477872, 1796079477886, '{"type":"tool","id":"call-6213007b-810d-44db-9254-5f2d7313dc71","name":"read","executed":false,"state":{"status":"completed","input":{"path":"notes.txt"},"content":[{"type":"text","text":"Read file notes.txt, lines 1-3\n1: alpha\n2: beta\n3: gamma"}],"metadata":{"truncated":false}},"time":{"created":1796079477872,"ran":1796079477881,"completed":1796079477886}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eade492001pa147VFWqaYY4K', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'text', NULL, 1796079479924, 1796079480030, '{"type":"text","text":"beta"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eadf409001cet2yTvlp64mKE', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'reasoning', NULL, 1796079483978, 1796079484982, '{"type":"reasoning","text":"I need to call subagent once, then end my response with LAUNCHED.","native":{"reasoningField":"reasoning_content"},"time":{"created":1796079483978,"completed":1796079484982}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eadf409001cet2yTvlp64mKE', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 1, 'tool', 'call-8ab7875c-0fe2-46c5-b23c-7c4ab080b657', 1796079484894, 1796079484990, '{"type":"tool","id":"call-8ab7875c-0fe2-46c5-b23c-7c4ab080b657","name":"subagent","executed":false,"state":{"status":"completed","input":{"agent":"general","description":"probe child","prompt":"Reply with exactly the word CHILDDONE and nothing else."},"content":[{"type":"text","text":"The subagent is working in the background (sessionID: ses_dd151ffc4ffewPTevDdHdMIi1K). You will receive a <background-result kind=\"subagent\"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactive…[+262]"}],"metadata":{"sessionID":"ses_dd151ffc4ffewPTevDdHdMIi1K","status":"running","truncated":false}},"time":{"created":1796079484894,"ran":1796079484984,"completed":1796079484990}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae00540013dehqoIYcwVSM7', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'text', NULL, 1796079485682, 1796079485690, '{"type":"text","text":"LAUNCHED"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae046a00175gE2H4125cyny', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'text', NULL, 1796079486837, 1796079486843, '{"type":"text","text":"GOTCHILD"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae2228001D3ifUzI7eqgSNM', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'reasoning', NULL, 1796079495354, 1796079497442, '{"type":"reasoning","text":"The user typed \"/undo\" — likely a command. There''s no undo tool. The user seems to want to undo the last action. I should respond. Since /undo is not a real command in this environment, I should clarify what they want undone, or acknowledge…[+258]","native":{"reasoningField":"reasoning_content"},"time":{"created":1796079495354,"completed":1796079497442}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae2228001D3ifUzI7eqgSNM', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 1, 'text', NULL, 1796079496429, 1796079497446, '{"type":"text","text":"I don''t have an undo command, and there''s nothing in this conversation I can revert on my own. The last steps were: a `read` of `notes.txt`, one `subagent` launch (session `ses_dd151ffc4ffewPTevDdHdMIi1K`), and the replies `LAUNCHED` / `GOT…[+154]"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae32cb001hybPDq7q3hxc2p', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'text', NULL, 1796079499265, 1796079499285, '{"type":"text","text":"AFTERUNDO"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae3f39001mO149oX8RSwrw6', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'reasoning', NULL, 1796079507261, 1796079508709, '{"type":"reasoning","text":"The user typed \"/new\" — likely wants a new session. There''s no tool to create a new session directly... Actually there''s opencode tools; maybe a session create. But /new is a client command. I should respond briefly: can''t start a new sessi…[+259]","native":{"reasoningField":"reasoning_content"},"time":{"created":1796079507261,"completed":1796079508709}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae3f39001mO149oX8RSwrw6', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 1, 'text', NULL, 1796079508285, 1796079508712, '{"type":"text","text":"I can''t start a new session from inside this one — `/new` is handled by your OpenCode client, so it needs to be run there rather than sent as a message. If you want, I can instead summarize this session so you can carry it into a fresh one."}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae5d00001wWJ0xQGPTHjipE', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 0, 'reasoning', NULL, 1796079509952, 1796079510603, '{"type":"reasoning","text":"Just output 1..40 each on own line, then DONE. No tools needed.","native":{"reasoningField":"reasoning_content"},"time":{"created":1796079509952,"completed":1796079510603}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae5d00001wWJ0xQGPTHjipE', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 1, 'text', NULL, 1796079510186, 1796079510606, '{"type":"text","text":"1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n21\n22\n23\n24\n25\n26\n27\n28\n29\n30\n31\n32\n33\n34\n35\n36\n37\n38\n39\n40\nDONE"}');
INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, revert, agent, model, time_created, time_updated) VALUES ('ses_dd151ffc4ffewPTevDdHdMIi1K', 'fc576798868d4279faee62f9a61cb72ae920dc86', 'ses_dd1522c91ffePvE3Vpua7cvFBH', 'shiny-tiger', '<CAPTURE_SANDBOX>/iso/a/repo', 'probe child', '2.4.2', NULL, 'general', '{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"}', 1796079484988, 1796079486046);
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae003d0023abIQpohtboKeG', 'ses_dd151ffc4ffewPTevDdHdMIi1K', 'user', 4, 1796079484995, 1796079484995, '{"time":{"created":1796079484995},"text":"You are a subagent spawned by another session.\nReply with exactly the word CHILDDONE and nothing else."}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae00440011LmPiRSX3dtw26', 'ses_dd151ffc4ffewPTevDdHdMIi1K', 'assistant', 5, 1796079484998, 1796079486047, '{"time":{"created":1796079484998,"firstToken":1796079486029,"streamed":1796079486036,"completed":1796079486046},"agent":"general","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":1487,"output":6,"reasoning":0,"cache":{"read":4352,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eae0461001yip0zWpT106Ub4', 'ses_dd151ffc4ffewPTevDdHdMIi1K', 'idle', 11, 1796079486049, 1796079486049, '{"time":{"created":1796079486049},"outcome":"succeeded"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eae00440011LmPiRSX3dtw26', 'ses_dd151ffc4ffewPTevDdHdMIi1K', 0, 'text', NULL, 1796079486029, 1796079486034, '{"type":"text","text":"CHILDDONE"}');
INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, revert, agent, model, time_created, time_updated) VALUES ('ses_dd150d2d4ffe47J3UGSckq5j0X', 'fc576798868d4279faee62f9a61cb72ae920dc86', NULL, 'jolly-moon', '<CAPTURE_SANDBOX>/iso/a/repo', 'Reply with ALPHA', '2.4.2', '{"messageID":"msg_22eaf38ff001PPvNmI9Pa4PZfs","snapshot":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]}', 'build', '{"id":"deepseek-v4.1-flash-free","providerID":"opencode"}', 1796079562032, 1796079569058);
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaf2d2c0013IyMdzGOJBKn5u', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 'user', 4, 1796079562082, 1796079562083, '{"time":{"created":1796079562082},"text":"Reply with exactly the word ALPHA and nothing else.","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaf2d6c001bWA8WDYBQ3n1aR', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 'assistant', 5, 1796079562095, 1796079563250, '{"time":{"created":1796079562095,"firstToken":1796079563236,"streamed":1796079563239,"completed":1796079563249},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":119,"output":5,"reasoning":0,"cache":{"read":6656,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaf31f6001dnyafFoXRA7Odh', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 'idle', 11, 1796079563254, 1796079563255, '{"time":{"created":1796079563254},"outcome":"succeeded"}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaf38ff001PPvNmI9Pa4PZfs', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 'user', 16, 1796079565066, 1796079565066, '{"time":{"created":1796079565066},"text":"Reply with exactly the word BETA and nothing else.","files":[],"agents":[]}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaf390d00198p44mfZQWY7rP', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 'assistant', 17, 1796079565072, 1796079566671, '{"time":{"created":1796079565072,"firstToken":1796079566352,"streamed":1796079566655,"completed":1796079566670},"agent":"build","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode","variant":"default"},"content":[],"snapshot":{"start":"810bc2bc956b52d585734ea40df682523b5b3df1","end":"810bc2bc956b52d585734ea40df682523b5b3df1","files":[]},"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":138,"output":4,"reasoning":15,"cache":{"read":6656,"write":0}}}');
INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_22eaf3f52001veOJ60Ytvb3DTu', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 'idle', 25, 1796079566674, 1796079566674, '{"time":{"created":1796079566674},"outcome":"succeeded"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eaf2d6c001bWA8WDYBQ3n1aR', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 0, 'text', NULL, 1796079563237, 1796079563239, '{"type":"text","text":"ALPHA"}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eaf390d00198p44mfZQWY7rP', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 0, 'reasoning', NULL, 1796079566356, 1796079566653, '{"type":"reasoning","text":"The user asks me to reply with exactly \"BETA\". Straightforward.","native":{"reasoningField":"reasoning_content"},"time":{"created":1796079566356,"completed":1796079566653}}');
INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES ('msg_22eaf390d00198p44mfZQWY7rP', 'ses_dd150d2d4ffe47J3UGSckq5j0X', 1, 'text', NULL, 1796079566643, 1796079566655, '{"type":"text","text":"BETA"}');
