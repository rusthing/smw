/*==============================================================*/
/* SMW PostgreSQL baseline                                      */
/* 所有时间戳均为毫秒；ID 由 idworker 生成，不使用数据库自增。   */
/* 生命周期列统一使用 *_status，避免使用保留字 status。          */
/*==============================================================*/

/*==============================================================*/
/* Table: smw_definition                                         */
/*==============================================================*/
create table smw_definition (
   id                        INT8         not null,
   app_code                  VARCHAR(64)  not null,
   process_key               VARCHAR(128) not null,
   name                      VARCHAR(100) not null,
   category                  VARCHAR(64)  null,
   description               VARCHAR(1000) null,
   current_draft_version_id  INT8         null,
   current_published_version_id INT8      null,
   enabled                   BOOL         not null default true,
   business_key_required     BOOL         not null default false,
   allow_multiple_active     BOOL         not null default true,
   remark                    VARCHAR(500) null,
   creater_id                INT8         not null,
   create_ms                  INT8         not null,
   updater_id                INT8         not null,
   update_ms                 INT8         not null,
   constraint pk_smw_definition primary key (id),
   constraint uk_smw_definition_app_process unique (app_code, process_key)
);

comment on table smw_definition is '流程定义聚合根：维护应用域、流程标识、当前草稿/已发布版本指针和业务键策略。';
comment on column smw_definition.id is 'ID，由 idworker 生成，全局唯一。';
comment on column smw_definition.app_code is '应用域编码；实例、命令和 endpoint 的隔离维度。@len 1..=64';
comment on column smw_definition.process_key is '流程标识；同一 app_code 内唯一。@len 1..=128';
comment on column smw_definition.name is '流程名称，用于列表和展示。@len 1..=100';
comment on column smw_definition.category is '流程分类。@len 0..=64';
comment on column smw_definition.description is '流程说明。@len 0..=1000';
comment on column smw_definition.current_draft_version_id is '当前草稿版本 ID；首次保存草稿时为空，版本创建后在同一事务更新指针。';
comment on column smw_definition.current_published_version_id is '当前已发布版本 ID；没有已发布版本时为空。存量实例仍绑定自己的版本。';
comment on column smw_definition.enabled is '流程是否允许发起新实例；停用不影响存量实例按原版本运行。';
comment on column smw_definition.business_key_required is '启动时是否必须提供 business_key。';
comment on column smw_definition.allow_multiple_active is '同一 app_code/process_key/business_key 是否允许并存多个活跃实例；为 false 时由实例 active_business_key 部分唯一索引兜底。';
comment on column smw_definition.remark is '备注。@len 0..=500';
comment on column smw_definition.creater_id is '创建者 ID；系统写入为 0。';
comment on column smw_definition.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_definition.updater_id is '最后更新者 ID；系统写入为 0。';
comment on column smw_definition.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_definition_app_category on smw_definition (app_code, category, update_ms desc);

/*==============================================================*/
/* Table: smw_definition_version                                */
/*==============================================================*/
create table smw_definition_version (
   id                  INT8         not null,
   definition_id       INT8         not null,
   version_no          INT4         not null,
   version_status      INT2         not null default 0,
   schema_version      INT4         not null,
   definition_json     JSONB        not null,
   normalized_hash     VARCHAR(64)  not null,
   validation_json     JSONB        null,
   validation_ms       INT8         null,
   published_ms        INT8         null,
   change_summary      VARCHAR(1000) null,
   creater_id          INT8         not null,
   create_ms           INT8         not null,
   updater_id          INT8         not null,
   update_ms           INT8         not null,
   constraint pk_smw_definition_version primary key (id),
   constraint uk_smw_definition_version_no unique (definition_id, version_no)
);

comment on table smw_definition_version is '不可变流程版本快照；已发布版本的 definition_json 不允许原地修改。';
comment on column smw_definition_version.id is 'ID，由 idworker 生成。';
comment on column smw_definition_version.definition_id is '所属流程定义 ID。';
comment on column smw_definition_version.version_no is '定义内单调递增的版本号，从 1 开始。';
comment on column smw_definition_version.version_status is '版本状态：0=草稿，1=已发布，2=已停用，3=已归档。';
comment on column smw_definition_version.schema_version is '流程定义 JSON schema 版本；不支持的版本不得发布。';
comment on column smw_definition_version.definition_json is '完整 ProcessDefinition JSONB，包含状态、转移、任务、计时器、动作、补偿、子流程和变量策略。';
comment on column smw_definition_version.normalized_hash is '规范化定义的 SHA-256 摘要，忽略画布坐标，用于重复发布检测和差异比较。@len 64';
comment on column smw_definition_version.validation_json is '最近一次校验结果摘要（错误、警告、校验器版本等）；原始敏感内容不得写入。';
comment on column smw_definition_version.validation_ms is '最近一次校验时间戳，单位毫秒。';
comment on column smw_definition_version.published_ms is '发布时间戳；未发布为空，单位毫秒。';
comment on column smw_definition_version.change_summary is '本版本变更说明。@len 0..=1000';
comment on column smw_definition_version.creater_id is '创建者 ID；系统写入为 0。';
comment on column smw_definition_version.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_definition_version.updater_id is '最后更新者 ID；发布后只允许受控的版本状态变更。';
comment on column smw_definition_version.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_definition_version_status on smw_definition_version (definition_id, version_status, version_no desc);
create index idx_smw_definition_version_hash on smw_definition_version (definition_id, normalized_hash);

/*==============================================================*/
/* Table: smw_endpoint                                          */
/*==============================================================*/
create table smw_endpoint (
   id                    INT8         not null,
   app_code              VARCHAR(64)  not null,
   endpoint_code         VARCHAR(128) not null,
   name                  VARCHAR(100) not null,
   base_url              VARCHAR(1000) not null,
   auth_type             INT2         not null default 0,
   secret_ref            VARCHAR(255) null,
   header_allowlist_json JSONB        not null default '[]'::jsonb,
   network_policy_json   JSONB        not null default '{}'::jsonb,
   timeout_ms            INT4         not null default 10000,
   max_response_bytes    INT4         not null default 1048576,
   enabled               BOOL         not null default true,
   remark                VARCHAR(500) null,
   creater_id            INT8         not null,
   create_ms             INT8         not null,
   updater_id            INT8         not null,
   update_ms             INT8         not null,
   constraint pk_smw_endpoint primary key (id),
   constraint uk_smw_endpoint_app_code unique (app_code, endpoint_code)
);

comment on table smw_endpoint is 'HTTP 动作受控 endpoint；只保存密钥引用，不保存明文密钥。';
comment on column smw_endpoint.id is 'ID，由 idworker 生成。';
comment on column smw_endpoint.app_code is '所属应用域编码。';
comment on column smw_endpoint.endpoint_code is '应用内唯一 endpoint 编码，供流程定义引用。@len 1..=128';
comment on column smw_endpoint.name is 'endpoint 展示名称。@len 1..=100';
comment on column smw_endpoint.base_url is '受控基础 URL；执行前仍需应用 SSRF、重定向和内网地址策略。';
comment on column smw_endpoint.auth_type is '鉴权类型：0=无，1=Bearer，2=Basic，3=自定义Header，4=服务签名；实际凭据由 secret_ref 解析。';
comment on column smw_endpoint.secret_ref is '配置中心或密钥系统的引用，不是密钥正文。@len 0..=255';
comment on column smw_endpoint.header_allowlist_json is '允许从动作模板透传的请求头名称 JSON 数组；不得包含密钥或 Cookie 隐式透传规则。';
comment on column smw_endpoint.network_policy_json is '网络策略 JSONB：允许主机、内网地址策略、重定向上限、请求大小等。';
comment on column smw_endpoint.timeout_ms is '默认请求超时，单位毫秒。';
comment on column smw_endpoint.max_response_bytes is '允许读取的最大响应字节数。';
comment on column smw_endpoint.enabled is '是否允许新动作引用。';
comment on column smw_endpoint.remark is '备注。@len 0..=500';
comment on column smw_endpoint.creater_id is '创建者 ID；系统写入为 0。';
comment on column smw_endpoint.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_endpoint.updater_id is '最后更新者 ID。';
comment on column smw_endpoint.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_endpoint_app_enabled on smw_endpoint (app_code, enabled, endpoint_code);

/*==============================================================*/
/* Table: smw_instance                                          */
/*==============================================================*/
create table smw_instance (
   id                     INT8         not null,
   app_code               VARCHAR(64)  not null,
   process_key            VARCHAR(128) not null,
   definition_id          INT8         not null,
   definition_version_id  INT8         not null,
   version_no             INT4         not null,
   business_key           VARCHAR(255) null,
   active_business_key    VARCHAR(255) null,
   instance_status        INT2         not null default 1,
   variables_json         JSONB        not null default '{}'::jsonb,
   context_json           JSONB        not null default '{}'::jsonb,
   current_state_json     JSONB        not null default '[]'::jsonb,
   result_json            JSONB        null,
   revision               INT8         not null default 0,
   depth                  INT4         not null default 0,
   started_ms             INT8         not null,
   ended_ms               INT8         null,
   last_transition_ms     INT8         null,
   stuck_since_ms         INT8         null,
   suspend_reason         VARCHAR(1000) null,
   end_reason             VARCHAR(1000) null,
   creater_id             INT8         not null,
   create_ms              INT8         not null,
   updater_id             INT8         not null,
   update_ms              INT8         not null,
   constraint pk_smw_instance primary key (id)
);

comment on table smw_instance is '工作流实例当前态；定义版本、变量、活动状态快照和 revision 与命令事务一起更新。';
comment on column smw_instance.id is '实例 ID，由 idworker 生成。';
comment on column smw_instance.app_code is '应用域编码，冗余自定义以支持隔离查询。';
comment on column smw_instance.process_key is '流程标识，冗余自定义以支持列表筛选。';
comment on column smw_instance.definition_id is '流程定义 ID。';
comment on column smw_instance.definition_version_id is '实例绑定且始终用于执行的不可变版本 ID；显式迁移后才改变。';
comment on column smw_instance.version_no is '绑定版本号，冗余用于展示和筛选。';
comment on column smw_instance.business_key is '业务关联键；实例结束后仍保留用于历史查询。@len 0..=255';
comment on column smw_instance.active_business_key is '活跃业务键去重槽：仅当定义禁止同键多活跃实例且实例未结束时等于 business_key，否则为空；结束/取消/终止时必须清空。';
comment on column smw_instance.instance_status is '实例状态：1=运行中，2=已挂起，3=已完成，4=失败，5=已取消，6=已终止，7=卡住待处理。';
comment on column smw_instance.variables_json is '实例变量 JSONB；写入前按变量策略校验大小、深度和顶层白名单，敏感值脱敏后才能用于展示。';
comment on column smw_instance.context_json is '启动输入、业务关联和受限上下文 JSONB；不保存密钥。';
comment on column smw_instance.current_state_json is '当前活动令牌树快照 JSONB，详情和只读运行图优先读取；权威令牌仍在 smw_state_token。';
comment on column smw_instance.result_json is '完成、失败或终止时的结果/错误摘要 JSONB。';
comment on column smw_instance.revision is '实例乐观并发版本，每次成功状态推进递增；不是 update_ms。';
comment on column smw_instance.depth is '子流程嵌套深度，根实例为 0；运行时不得超过定义和服务配置上限。';
comment on column smw_instance.started_ms is '启动时间戳，单位毫秒。';
comment on column smw_instance.ended_ms is '进入终态的时间戳；活跃实例为空。';
comment on column smw_instance.last_transition_ms is '最近一次成功状态转移时间戳，用于巡检和列表排序。';
comment on column smw_instance.stuck_since_ms is '检测到自动转移循环或长时间无进展的起始时间；非卡住状态为空。';
comment on column smw_instance.suspend_reason is '挂起原因。@len 0..=1000';
comment on column smw_instance.end_reason is '完成失败、取消或终止原因。@len 0..=1000';
comment on column smw_instance.creater_id is '创建者/启动操作人 ID；系统启动为 0。';
comment on column smw_instance.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_instance.updater_id is '最后更新者 ID。';
comment on column smw_instance.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_instance_list on smw_instance (app_code, process_key, instance_status, update_ms desc);
create index idx_smw_instance_app_update on smw_instance (app_code, update_ms desc);
create index idx_smw_instance_business on smw_instance (app_code, process_key, business_key, create_ms desc);
create index idx_smw_instance_version on smw_instance (definition_version_id);
create index idx_smw_instance_creator on smw_instance (creater_id, create_ms desc);
create index idx_smw_instance_stuck on smw_instance (instance_status, stuck_since_ms) where instance_status = 7;
create unique index uk_smw_instance_active_business on smw_instance (app_code, process_key, active_business_key)
   where active_business_key is not null;

/*==============================================================*/
/* Table: smw_command                                           */
/*==============================================================*/
create table smw_command (
   id                  INT8         not null,
   app_code            VARCHAR(64)  not null,
   command_id          VARCHAR(128) not null,
   instance_id         INT8         null,
   command_type        INT2         not null,
   expected_revision   INT8         null,
   payload_hash        VARCHAR(64)  not null,
   request_json        JSONB        not null default '{}'::jsonb,
   actor_json          JSONB        not null default '{}'::jsonb,
   command_status      INT2         not null default 0,
   result_json         JSONB        null,
   error_code          VARCHAR(64)  null,
   error_message       VARCHAR(2000) null,
   source              VARCHAR(32)  not null default 'api',
   operator_id         INT8         not null default 0,
   attempt_count       INT4         not null default 0,
   lease_owner         VARCHAR(128) null,
   lease_until_ms      INT8         null,
   started_ms          INT8         null,
   heartbeat_ms        INT8         null,
   finished_ms         INT8         null,
   creater_id          INT8         not null,
   create_ms           INT8         not null,
   updater_id          INT8         not null,
   update_ms           INT8         not null,
   constraint pk_smw_command primary key (id),
   constraint uk_smw_command_app_command unique (app_code, command_id)
);

comment on table smw_command is '命令幂等与首次结果台账；启动命令可在实例创建前落库，同 app_code + command_id 重放返回首次结果。';
comment on column smw_command.id is '内部命令记录 ID，由 idworker 生成。';
comment on column smw_command.app_code is '应用域编码，与 command_id 组成幂等键。';
comment on column smw_command.command_id is '调用方生成的命令唯一标识；不是本表主键。@len 1..=128';
comment on column smw_command.instance_id is '目标实例 ID；启动命令在实例尚未创建时为空，创建后回填。';
comment on column smw_command.command_type is '命令类型：1=启动，2=事件，3=取消，4=终止，5=挂起，6=恢复，7=完成任务，8=重试作业，9=跳过作业，10=补偿，11=版本迁移，12=任务改派，13=计时器触发，14=子流程结果，15=管理员恢复。';
comment on column smw_command.expected_revision is '调用方期望的实例 revision；为空表示不做版本前置校验，行锁和原子推进仍生效。';
comment on column smw_command.payload_hash is '规范化命令载荷 SHA-256；同键不同摘要必须返回冲突。';
comment on column smw_command.request_json is '已脱敏命令请求快照 JSONB；禁止保存密钥和未脱敏敏感字段。';
comment on column smw_command.actor_json is '操作人及可信主体集合快照 JSONB；角色/组织只能来自可信提供者。';
comment on column smw_command.command_status is '处理状态：0=处理中，1=成功，2=业务失败，3=已忽略/重复事件结论，4=可重试失败。';
comment on column smw_command.result_json is '首次成功或可重放结果 JSONB，包括实例 revision、状态和任务处理结果。';
comment on column smw_command.error_code is '首次失败的稳定错误分类码，如 VERSION_CONFLICT、EVENT_NOT_ACCEPTED。';
comment on column smw_command.error_message is '脱敏后的错误摘要。@len 0..=2000';
comment on column smw_command.source is '命令来源：api/http、nats、timer、worker、subprocess、system 等。@len 1..=32';
comment on column smw_command.operator_id is '真实网关注入用户或系统主体 ID；系统为 0。';
comment on column smw_command.attempt_count is '命令执行/恢复尝试次数。';
comment on column smw_command.lease_owner is '正在处理该命令的 worker 实例标识。';
comment on column smw_command.lease_until_ms is '命令处理租约到期时间戳，单位毫秒；过期后可巡检或接管。';
comment on column smw_command.started_ms is '首次开始处理时间戳，单位毫秒。';
comment on column smw_command.heartbeat_ms is '最近执行心跳时间戳，用于区分正常长事务和僵尸命令。';
comment on column smw_command.finished_ms is '首次进入终态的时间戳，单位毫秒。';
comment on column smw_command.creater_id is '创建者 ID，通常等于 operator_id。';
comment on column smw_command.create_ms is '接收命令时间戳，单位毫秒。';
comment on column smw_command.updater_id is '最后更新者 ID。';
comment on column smw_command.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_command_instance on smw_command (instance_id, create_ms desc);
create index idx_smw_command_status_lease on smw_command (command_status, lease_until_ms);
create index idx_smw_command_operator_time on smw_command (operator_id, create_ms desc);

/*==============================================================*/
/* Table: smw_state_token                                       */
/*==============================================================*/
create table smw_state_token (
   id               INT8         not null,
   instance_id      INT8         not null,
   parent_token_id  INT8         null,
   state_id         VARCHAR(128) not null,
   region_id        VARCHAR(128) null,
   token_kind       INT2         not null default 1,
   history_kind     INT2         null,
   history_json     JSONB        null,
   entered_command_id VARCHAR(128) null,
   entered_ms       INT8         not null,
   sort_order       INT4         not null default 100,
   creater_id       INT8         not null,
   create_ms        INT8         not null,
   updater_id       INT8         not null,
   update_ms        INT8         not null,
   constraint pk_smw_state_token primary key (id),
   constraint uk_smw_state_token_instance_state_kind unique (instance_id, state_id, token_kind)
);

comment on table smw_state_token is '实例当前活动状态令牌树及历史状态快照；退出时删除活动令牌，历史节点按定义保存可恢复配置。';
comment on column smw_state_token.id is '令牌 ID，由 idworker 生成。';
comment on column smw_state_token.instance_id is '所属实例 ID。';
comment on column smw_state_token.parent_token_id is '父区域/复合状态令牌 ID；根令牌为空。';
comment on column smw_state_token.state_id is '流程版本内的状态节点 ID。@len 1..=128';
comment on column smw_state_token.region_id is '并行区域 ID；非区域令牌可为空。';
comment on column smw_state_token.token_kind is '令牌类型：1=活动令牌，2=浅/深历史快照。同一实例、状态和类型只保留一行。';
comment on column smw_state_token.history_kind is '历史类型：1=浅历史，2=深历史；仅 token_kind=2 时有值。';
comment on column smw_state_token.history_json is '离开历史状态时保存的直接子状态或完整后代活动配置 JSONB。';
comment on column smw_state_token.entered_command_id is '进入该状态的业务 command_id。@len 0..=128';
comment on column smw_state_token.entered_ms is '进入状态或记录历史的时间戳，单位毫秒。';
comment on column smw_state_token.sort_order is '同一父令牌下的稳定顺序，用于轨迹展示和确定的进入/退出顺序。';
comment on column smw_state_token.creater_id is '创建者 ID；运行时通常为 0。';
comment on column smw_state_token.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_state_token.updater_id is '最后更新者 ID。';
comment on column smw_state_token.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_state_token_parent on smw_state_token (parent_token_id);
create index idx_smw_state_token_instance_kind on smw_state_token (instance_id, token_kind, sort_order);

/*==============================================================*/
/* Table: smw_transition                                        */
/*==============================================================*/
create table smw_transition (
   id                     INT8         not null,
   instance_id            INT8         not null,
   definition_version_id  INT8         not null,
   command_record_id      INT8         null,
   command_id             VARCHAR(128) not null,
   app_code               VARCHAR(64)  not null,
   process_key            VARCHAR(128) not null,
   business_key           VARCHAR(255) null,
   transition_id          VARCHAR(128) null,
   event_name             VARCHAR(128) null,
   event_payload_json     JSONB        null,
   guard_results_json    JSONB        null,
   before_state_json      JSONB        not null,
   after_state_json       JSONB        not null,
   variable_diff_json     JSONB        null,
   effects_json           JSONB        null,
   revision_before        INT8         not null,
   revision_after         INT8         not null,
   transition_status      INT2         not null default 1,
   error_code             VARCHAR(64)  null,
   operator_id            INT8         not null default 0,
   source                 VARCHAR(32)  not null,
   occurred_ms            INT8         not null,
   creater_id             INT8         not null,
   create_ms              INT8         not null,
   updater_id             INT8         not null,
   update_ms              INT8         not null,
   constraint pk_smw_transition primary key (id)
);

comment on table smw_transition is '追加式状态转移历史：保存定义版本、事件、守卫摘要、前后活动配置、操作人和命令关联。';
comment on column smw_transition.id is '历史记录 ID，由 idworker 生成。';
comment on column smw_transition.instance_id is '所属实例 ID。';
comment on column smw_transition.definition_version_id is '本次转移使用的不可变定义版本 ID。';
comment on column smw_transition.command_record_id is '关联内部命令记录 ID；系统内部自动转移可为空。';
comment on column smw_transition.command_id is '业务命令幂等标识，冗余用于链路追踪。';
comment on column smw_transition.app_code is '应用域编码，支持跨实例历史检索。';
comment on column smw_transition.process_key is '流程标识，冗余用于历史筛选。';
comment on column smw_transition.business_key is '发生转移时的业务关联键。';
comment on column smw_transition.transition_id is '命中的定义转移节点 ID；初始进入或自动步骤可按阶段为空。';
comment on column smw_transition.event_name is '触发事件名；自动/默认转移可为空。';
comment on column smw_transition.event_payload_json is '已脱敏事件载荷摘要 JSONB，不保存敏感字段原文。';
comment on column smw_transition.guard_results_json is '守卫逐项求值结果摘要 JSONB，包含条件路径、结果和错误分类，不包含密钥。';
comment on column smw_transition.before_state_json is '转移前活动状态令牌树快照 JSONB。';
comment on column smw_transition.after_state_json is '转移后活动状态令牌树快照 JSONB。';
comment on column smw_transition.variable_diff_json is '变量 set/merge/remove 差分 JSONB；敏感值按定义脱敏。';
comment on column smw_transition.effects_json is '本次规划的 entry/exit 动作、任务、计时器和内部事件摘要 JSONB。';
comment on column smw_transition.revision_before is '转移前实例 revision。';
comment on column smw_transition.revision_after is '转移后实例 revision。';
comment on column smw_transition.transition_status is '结果：1=已提交，2=已忽略，3=拒绝/失败，4=达到步数上限暂停。';
comment on column smw_transition.error_code is '失败或拒绝的稳定错误码。';
comment on column smw_transition.operator_id is '操作人 ID；系统自动转移为 0。';
comment on column smw_transition.source is '触发来源，如 api、timer、event、subprocess、recovery。';
comment on column smw_transition.occurred_ms is '业务发生时间戳，单位毫秒，用于历史排序和保留清理。';
comment on column smw_transition.creater_id is '创建者 ID，通常等于 operator_id。';
comment on column smw_transition.create_ms is '记录写入时间戳，单位毫秒。';
comment on column smw_transition.updater_id is '更新者 ID；历史只追加，固定为 0。';
comment on column smw_transition.update_ms is '更新时间戳；只追加记录与 create_ms 相同。';

create index idx_smw_transition_instance_time on smw_transition (instance_id, occurred_ms desc, id desc);
create index idx_smw_transition_app_time on smw_transition (app_code, process_key, occurred_ms desc);
create index idx_smw_transition_command on smw_transition (command_record_id);
create index idx_smw_transition_operator_time on smw_transition (operator_id, occurred_ms desc);
create index idx_smw_transition_cleanup on smw_transition (occurred_ms);

/*==============================================================*/
/* Table: smw_task                                              */
/*==============================================================*/
create table smw_task (
   id                     INT8         not null,
   instance_id            INT8         not null,
   definition_version_id  INT8         not null,
   parent_task_id         INT8         null,
   app_code               VARCHAR(64)  not null,
   process_key            VARCHAR(128) not null,
   business_key           VARCHAR(255) null,
   task_definition_id     VARCHAR(128) not null,
   state_id               VARCHAR(128) not null,
   task_name              VARCHAR(100) not null,
   task_mode              INT2         not null default 1,
   task_status            INT2         not null default 1,
   round_no               INT4         not null default 1,
   task_seq               INT4         not null default 0,
   completion_rule_json   JSONB        null,
   assignee_id            INT8         null,
   claimed_ms             INT8         null,
   handled_by             INT8         null,
   handled_ms             INT8         null,
   handle_result          INT2         null,
   handle_comment         VARCHAR(1000) null,
   form_data_json         JSONB        null,
   due_ms                 INT8         null,
   reminder_ms            INT8         null,
   reminded_ms            INT8         null,
   expire_policy_json     JSONB        null,
   revision               INT8         not null default 0,
   creater_id             INT8         not null,
   create_ms              INT8         not null,
   updater_id             INT8         not null,
   update_ms              INT8         not null,
   constraint pk_smw_task primary key (id),
   constraint uk_smw_task_instance_def_round_seq unique (instance_id, task_definition_id, round_no, task_seq)
);

comment on table smw_task is '人工任务当前状态与办理信息；候选人快照在 smw_task_subject，审批前后主体变化同时写审计。';
comment on column smw_task.id is '任务 ID，由 idworker 生成。';
comment on column smw_task.instance_id is '所属流程实例 ID。';
comment on column smw_task.definition_version_id is '任务来源的流程定义版本 ID。';
comment on column smw_task.parent_task_id is '加签/委派产生的新任务所对应的原任务 ID；普通任务为空。';
comment on column smw_task.app_code is '应用域编码，用于待办和隔离查询。';
comment on column smw_task.process_key is '流程标识，用于待办筛选。';
comment on column smw_task.business_key is '业务关联键，用于待办展示和精确筛选。';
comment on column smw_task.task_definition_id is '定义中的任务节点 ID。@len 1..=128';
comment on column smw_task.state_id is '任务所属状态节点 ID。';
comment on column smw_task.task_name is '任务名称快照。@len 1..=100';
comment on column smw_task.task_mode is '办理模式：1=单人，2=或签，3=会签，4=顺序审批。';
comment on column smw_task.task_status is '任务状态：1=待签收/待办理，2=已签收，3=已完成/通过，4=已驳回，5=已取消，6=已过期，7=已跳过，8=挂起。生命周期字段不允许普通编辑。';
comment on column smw_task.round_no is '同一任务定义因状态重入或顺序审批产生的轮次，从 1 开始。';
comment on column smw_task.task_seq is '同一实例、任务定义和轮次内的序号；普通任务为 0，加签等派生任务使用不同序号。';
comment on column smw_task.completion_rule_json is '完成条件、通过/驳回路由和加减签规则快照 JSONB。';
comment on column smw_task.assignee_id is '当前签收人用户 ID；未签收为空。角色/组织候选在主体表。';
comment on column smw_task.claimed_ms is '签收时间戳，单位毫秒。';
comment on column smw_task.handled_by is '最终办理人用户 ID。';
comment on column smw_task.handled_ms is '办理完成时间戳，单位毫秒。';
comment on column smw_task.handle_result is '办理结论：1=通过，2=驳回，3=退回，4=转办，5=委派，6=管理员改派；具体任务终态以 task_status 为准。';
comment on column smw_task.handle_comment is '办理意见或改派原因。@len 0..=1000';
comment on column smw_task.form_data_json is '办理表单数据 JSONB；按敏感路径策略脱敏和校验。';
comment on column smw_task.due_ms is '任务到期时间戳；为空表示无到期时间。';
comment on column smw_task.reminder_ms is '计划催办时间戳。';
comment on column smw_task.reminded_ms is '最近一次催办时间戳，用于防止重复催办。';
comment on column smw_task.expire_policy_json is '到期自动转移、升级或提醒策略快照 JSONB。';
comment on column smw_task.revision is '任务乐观并发版本，签收、改派和办理时递增。';
comment on column smw_task.creater_id is '创建者 ID；流程自动生成时为 0。';
comment on column smw_task.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_task.updater_id is '最后更新者 ID。';
comment on column smw_task.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_task_instance_status on smw_task (instance_id, task_status, create_ms);
create index idx_smw_task_assignee_todo on smw_task (assignee_id, task_status, due_ms);
create index idx_smw_task_app_assignee_todo on smw_task (app_code, assignee_id, task_status, due_ms, create_ms desc);
create index idx_smw_task_app_todo on smw_task (app_code, process_key, task_status, due_ms);
create index idx_smw_task_due on smw_task (task_status, due_ms);
create index idx_smw_task_parent on smw_task (parent_task_id);
create index idx_smw_task_business on smw_task (app_code, business_key, create_ms desc);

/*==============================================================*/
/* Table: smw_task_subject                                      */
/*==============================================================*/
create table smw_task_subject (
   id                 INT8         not null,
   task_id            INT8         not null,
   subject_kind       INT2         not null,
   subject_id         VARCHAR(128) not null,
   subject_name       VARCHAR(255) null,
   round_no           INT4         not null default 1,
   subject_status     INT2         not null default 1,
   is_current         BOOL         not null default true,
   resolution_source  INT2         not null default 1,
   responded_by       INT8         null,
   responded_ms       INT8         null,
   response_result    INT2         null,
   remark             VARCHAR(500) null,
   creater_id         INT8         not null,
   create_ms          INT8         not null,
   updater_id         INT8         not null,
   update_ms          INT8         not null,
   constraint pk_smw_task_subject primary key (id),
   constraint uk_smw_task_subject_unique unique (task_id, subject_kind, subject_id, round_no)
);

comment on table smw_task_subject is '任务候选主体快照：只保存用户/角色/组织等类型和标识；当前角色组织匹配由可信 ActorSubjectProvider 计算。';
comment on column smw_task_subject.id is '主体记录 ID，由 idworker 生成。';
comment on column smw_task_subject.task_id is '所属人工任务 ID。';
comment on column smw_task_subject.subject_kind is '主体类型：1=用户，2=角色，3=组织，4=临时委派，5=提供方自定义主体。';
comment on column smw_task_subject.subject_id is '主体标识；用户使用数字 ID 的字符串形式，角色/组织使用可信编码。@len 1..=128';
comment on column smw_task_subject.subject_name is '生成快照时的主体名称，仅用于展示，不参与鉴权。';
comment on column smw_task_subject.round_no is '审批/加签轮次；同一任务、类型、主体和轮次唯一，防止重复候选。';
comment on column smw_task_subject.subject_status is '主体状态：1=候选，2=已签收，3=已办理，4=已取消，5=已转办/移出，6=已委派，7=已拒绝。';
comment on column smw_task_subject.is_current is '是否为当前有效候选；转办、减签或轮次结束时置为 false，历史行保留。';
comment on column smw_task_subject.resolution_source is '来源：1=静态定义，2=业务方动态解析，3=可信主体提供者，4=人工改派/加签。';
comment on column smw_task_subject.responded_by is '实际响应人用户 ID；委托场景可能不同于 subject_id。';
comment on column smw_task_subject.responded_ms is '响应时间戳，单位毫秒。';
comment on column smw_task_subject.response_result is '响应结论：1=通过，2=驳回，3=退回，4=弃权，5=转办/委派。';
comment on column smw_task_subject.remark is '主体变更说明。@len 0..=500';
comment on column smw_task_subject.creater_id is '创建者 ID；自动解析时为 0。';
comment on column smw_task_subject.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_task_subject.updater_id is '最后更新者 ID。';
comment on column smw_task_subject.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_task_subject_lookup on smw_task_subject (subject_kind, subject_id, is_current, subject_status);
create index idx_smw_task_subject_task_current on smw_task_subject (task_id, is_current, round_no);
create index idx_smw_task_subject_active_candidate on smw_task_subject (subject_kind, subject_id, task_id)
   where is_current = true and subject_status in (1, 2);

/*==============================================================*/
/* Table: smw_timer                                             */
/*==============================================================*/
create table smw_timer (
   id                     INT8         not null,
   instance_id            INT8         not null,
   definition_version_id  INT8         not null,
   task_record_id         INT8         null,
   timer_definition_id    VARCHAR(128) not null,
   timer_kind             INT2         not null,
   state_id               VARCHAR(128) null,
   timer_status           INT2         not null default 1,
   due_ms                 INT8         not null,
   generation_no          INT8         not null default 1,
   attempt_count          INT4         not null default 0,
   max_attempts           INT4         not null default 8,
   lease_owner            VARCHAR(128) null,
   lease_until_ms         INT8         null,
   last_error             VARCHAR(2000) null,
   payload_json           JSONB        null,
   fired_command_id       VARCHAR(128) null,
   fired_ms               INT8         null,
   creater_id             INT8         not null,
   create_ms              INT8         not null,
   updater_id             INT8         not null,
   update_ms              INT8         not null,
   constraint pk_smw_timer primary key (id),
   constraint uk_smw_timer_instance_def_generation unique (instance_id, timer_definition_id, generation_no)
);

comment on table smw_timer is '状态超时、任务到期、延时事件和绝对时间触发器；通过状态、到期时间、代数和租约支持多副本安全扫描。';
comment on column smw_timer.id is '计时器 ID，由 idworker 生成。';
comment on column smw_timer.instance_id is '所属实例 ID。';
comment on column smw_timer.definition_version_id is '计时器定义来源版本 ID。';
comment on column smw_timer.task_record_id is '任务到期计时器关联的人工任务 ID；其他类型为空。';
comment on column smw_timer.timer_definition_id is '定义中的计时器节点 ID。@len 1..=128';
comment on column smw_timer.timer_kind is '类型：1=状态停留超时，2=任务到期，3=延时事件，4=绝对时间。';
comment on column smw_timer.state_id is '关联状态 ID；任务或纯事件计时器可为空。';
comment on column smw_timer.timer_status is '状态：1=待触发，2=已领取/触发中，3=已触发，4=已取消，5=失败/待重试，6=死信。';
comment on column smw_timer.due_ms is '下次到期时间戳，单位毫秒；重试时更新为下次重试时间。';
comment on column smw_timer.generation_no is '计时器注册代数；状态退出、取消后重建时递增，旧代数触发不得推进新状态。';
comment on column smw_timer.attempt_count is '已触发或执行尝试次数。';
comment on column smw_timer.max_attempts is '最大尝试次数，超过后进入失败/死信状态。';
comment on column smw_timer.lease_owner is '领取该计时器的 worker 标识。';
comment on column smw_timer.lease_until_ms is '租约到期时间戳；过期后可被其他副本接管。';
comment on column smw_timer.last_error is '最近一次触发失败的脱敏摘要。@len 0..=2000';
comment on column smw_timer.payload_json is '触发时注入的事件/命令参数 JSONB。';
comment on column smw_timer.fired_command_id is '成功触发后生成的业务 command_id，用于命令幂等和追踪。';
comment on column smw_timer.fired_ms is '实际触发时间戳，单位毫秒。';
comment on column smw_timer.creater_id is '创建者 ID；运行时为 0。';
comment on column smw_timer.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_timer.updater_id is '最后更新者 ID。';
comment on column smw_timer.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_timer_status_due on smw_timer (timer_status, due_ms);
create index idx_smw_timer_lease_recovery on smw_timer (timer_status, lease_until_ms);
create index idx_smw_timer_instance_status on smw_timer (instance_id, timer_status, due_ms);
create index idx_smw_timer_task on smw_timer (task_record_id);
create index idx_smw_timer_pending_due on smw_timer (due_ms, id) where timer_status in (1, 5);

/*==============================================================*/
/* Table: smw_job                                               */
/*==============================================================*/
create table smw_job (
   id                       INT8         not null,
   app_code                 VARCHAR(64)  not null,
   instance_id              INT8         not null,
   definition_version_id    INT8         not null,
   command_record_id        INT8         null,
   transition_record_id     INT8         null,
   endpoint_record_id       INT8         null,
   compensation_for_job_id  INT8         null,
   job_kind                 INT2         not null,
   job_status               INT2         not null default 1,
   action_id                VARCHAR(128) null,
   action_epoch             INT8         not null default 0,
   idempotency_key          VARCHAR(512) not null,
   handler_code             VARCHAR(128) null,
   handler_version          VARCHAR(64)  null,
   method                   VARCHAR(16)  null,
   request_url              VARCHAR(2000) null,
   request_headers_json     JSONB        null,
   request_json             JSONB        null,
   response_json            JSONB        null,
   response_status          INT4         null,
   error_class              VARCHAR(64)  null,
   error_detail             VARCHAR(2000) null,
   attempt_count            INT4         not null default 0,
   max_attempts             INT4         not null default 8,
   backoff_ms               INT8         not null default 1000,
   next_attempt_ms          INT8         null,
   lease_owner              VARCHAR(128) null,
   lease_until_ms           INT8         null,
   timeout_ms               INT4         not null default 10000,
   wait_for_result          BOOL         not null default false,
   failure_policy           INT2         not null default 1,
   result_event             VARCHAR(128) null,
   trace_id                 VARCHAR(64)  null,
   started_ms               INT8         null,
   heartbeat_ms             INT8         null,
   finished_ms              INT8         null,
   creater_id               INT8         not null,
   create_ms                INT8         not null,
   updater_id               INT8         not null,
   update_ms                INT8         not null,
   constraint pk_smw_job primary key (id),
   constraint uk_smw_job_app_idempotency unique (app_code, idempotency_key)
);

comment on table smw_job is '事务 outbox/统一动作作业：HTTP、事件、Rust、补偿和子流程调用与状态转移同事务落库，提交后异步至少一次执行。';
comment on column smw_job.id is '作业 ID，由 idworker 生成。';
comment on column smw_job.app_code is '应用域编码，与 idempotency_key 共同唯一。';
comment on column smw_job.instance_id is '所属实例 ID。';
comment on column smw_job.definition_version_id is '动作定义来源版本 ID。';
comment on column smw_job.command_record_id is '产生该作业的命令记录 ID；系统恢复或补偿命令可为空。';
comment on column smw_job.transition_record_id is '产生该作业的转移历史 ID；entry/exit 动作可关联具体转移阶段。';
comment on column smw_job.endpoint_record_id is 'HTTP 动作引用的受控 endpoint ID；非 HTTP 或受控绝对 URL 为空。';
comment on column smw_job.compensation_for_job_id is '补偿作业对应的正向作业 ID；普通作业为空。';
comment on column smw_job.job_kind is '作业类型：1=HTTP，2=持久化事件，3=Rust Handler，4=补偿，5=子流程调用，6=子流程结果通知。';
comment on column smw_job.job_status is '状态：1=待执行，2=执行中，3=成功，4=等待重试，5=死信，6=已跳过，7=已取消，8=等待结果回灌，9=补偿已暂停，10=补偿待人工确认。';
comment on column smw_job.action_id is '定义中的动作节点 ID。@len 0..=128';
comment on column smw_job.action_epoch is '动作实例代数；同一节点重新执行整个动作实例时递增，普通重试保持不变。';
comment on column smw_job.idempotency_key is '稳定业务幂等键，至少包含实例、命令/转移、动作节点和动作代数；重试不换键。@len 1..=512';
comment on column smw_job.handler_code is 'Rust Handler 编码；其他类型为空。';
comment on column smw_job.handler_version is 'Rust Handler 版本；执行时找不到必须明确失败，不得静默成功。';
comment on column smw_job.method is 'HTTP 方法，如 GET/POST/PUT/PATCH/DELETE。';
comment on column smw_job.request_url is '实际请求 URL 或受控路径；密钥只能来自 secret_ref，不得写入 URL 明文。';
comment on column smw_job.request_headers_json is '脱敏后的请求头 JSONB；Authorization、Cookie 等敏感值必须替换。';
comment on column smw_job.request_json is '脱敏请求体/事件载荷/Handler 输入 JSONB。';
comment on column smw_job.response_json is '脱敏响应体、事件发布结果或 Handler 结果 JSONB；超长响应截断并记录摘要。';
comment on column smw_job.response_status is 'HTTP 响应状态码；非 HTTP 或未收到响应为空。';
comment on column smw_job.error_class is '稳定错误分类，如 TIMEOUT、HTTP_5XX、HANDLER_NOT_FOUND、RESPONSE_TOO_LARGE。';
comment on column smw_job.error_detail is '脱敏错误摘要，不含密钥和敏感原文。@len 0..=2000';
comment on column smw_job.attempt_count is '已执行尝试次数。';
comment on column smw_job.max_attempts is '最大尝试次数；达到后进入死信。';
comment on column smw_job.backoff_ms is '当前退避基数或最近一次退避时长，单位毫秒。';
comment on column smw_job.next_attempt_ms is '下次可执行时间；待执行/等待重试扫描使用。';
comment on column smw_job.lease_owner is '领取作业的 worker 标识。';
comment on column smw_job.lease_until_ms is '执行租约到期时间戳；进程崩溃后可回收。';
comment on column smw_job.timeout_ms is '单次执行超时，单位毫秒。';
comment on column smw_job.wait_for_result is '是否等待动作结果后继续状态推进。';
comment on column smw_job.failure_policy is '失败策略：1=重试，2=忽略并转失败状态，3=挂起人工处理，4=进入补偿，5=忽略错误继续。';
comment on column smw_job.result_event is '动作成功后回灌的事件名；为空表示不回灌。';
comment on column smw_job.trace_id is '链路追踪 ID，与日志和 job attempt 关联。';
comment on column smw_job.started_ms is '首次开始执行时间戳，单位毫秒。';
comment on column smw_job.heartbeat_ms is '执行心跳时间戳，用于识别长时间运行但仍正常的动作。';
comment on column smw_job.finished_ms is '成功、死信、跳过或取消的终态时间戳。';
comment on column smw_job.creater_id is '创建者 ID；事务内由运行时写入，通常为 0。';
comment on column smw_job.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_job.updater_id is '最后更新者 ID；人工重试/跳过时记录操作人。';
comment on column smw_job.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_job_due on smw_job (job_status, next_attempt_ms);
create index idx_smw_job_due_pending on smw_job (next_attempt_ms, id) where job_status in (1, 4);
create index idx_smw_job_lease_recovery on smw_job (job_status, lease_until_ms);
create index idx_smw_job_instance_status on smw_job (instance_id, job_status, create_ms desc);
create index idx_smw_job_transition on smw_job (transition_record_id);
create index idx_smw_job_compensation on smw_job (compensation_for_job_id);
create index idx_smw_job_endpoint on smw_job (endpoint_record_id);
create index idx_smw_job_dead_letter on smw_job (app_code, job_status, update_ms desc) where job_status = 5;

/*==============================================================*/
/* Table: smw_job_attempt                                       */
/*==============================================================*/
create table smw_job_attempt (
   id                    INT8         not null,
   job_id                INT8         not null,
   attempt_no            INT4         not null,
   attempt_status        INT2         not null,
   worker_id             VARCHAR(128) null,
   started_ms            INT8         not null,
   ended_ms              INT8         null,
   duration_ms           INT4         null,
   http_status           INT4         null,
   error_class           VARCHAR(64)  null,
   error_detail          TEXT         null,
   request_headers_json  JSONB        null,
   request_json          JSONB        null,
   response_headers_json JSONB        null,
   response_json         JSONB        null,
   trace_id              VARCHAR(64)  null,
   creater_id            INT8         not null,
   create_ms             INT8         not null,
   updater_id            INT8         not null,
   update_ms             INT8         not null,
   constraint pk_smw_job_attempt primary key (id),
   constraint uk_smw_job_attempt_no unique (job_id, attempt_no)
);

comment on table smw_job_attempt is '作业每次执行的只追加记录；用于重试、崩溃恢复、响应分类和脱敏详情审计。';
comment on column smw_job_attempt.id is '尝试记录 ID，由 idworker 生成。';
comment on column smw_job_attempt.job_id is '所属作业 ID。';
comment on column smw_job_attempt.attempt_no is '作业内从 1 开始的尝试序号，与 job_id 联合唯一。';
comment on column smw_job_attempt.attempt_status is '尝试结果：1=成功，2=可重试失败，3=不可重试失败，4=超时，5=进程中断/未知，6=已跳过。';
comment on column smw_job_attempt.worker_id is '执行该次尝试的 worker 实例标识。';
comment on column smw_job_attempt.started_ms is '开始时间戳，单位毫秒。';
comment on column smw_job_attempt.ended_ms is '结束时间戳；崩溃导致未知结果时可为空。';
comment on column smw_job_attempt.duration_ms is '执行耗时，单位毫秒。';
comment on column smw_job_attempt.http_status is '本次 HTTP 响应状态码；未收到响应为空。';
comment on column smw_job_attempt.error_class is '错误分类码。';
comment on column smw_job_attempt.error_detail is '脱敏错误详情或截断的异常摘要；不参与 LIKE 关键字搜索。';
comment on column smw_job_attempt.request_headers_json is '本次实际请求头的脱敏 JSONB 快照。';
comment on column smw_job_attempt.request_json is '本次请求体/事件/Handler 输入的脱敏 JSONB 快照。';
comment on column smw_job_attempt.response_headers_json is '响应头的脱敏 JSONB 快照。';
comment on column smw_job_attempt.response_json is '响应体或执行结果的脱敏 JSONB 快照。';
comment on column smw_job_attempt.trace_id is '本次执行链路追踪 ID。';
comment on column smw_job_attempt.creater_id is '创建者 ID；worker 写入时为 0。';
comment on column smw_job_attempt.create_ms is '记录创建时间戳，通常等于 started_ms。';
comment on column smw_job_attempt.updater_id is '更新者 ID；尝试记录只追加，固定为 0。';
comment on column smw_job_attempt.update_ms is '更新时间戳；只追加记录与 create_ms 相同。';

create index idx_smw_job_attempt_job on smw_job_attempt (job_id, attempt_no desc);
create index idx_smw_job_attempt_started on smw_job_attempt (started_ms);

/*==============================================================*/
/* Table: smw_instance_link                                     */
/*==============================================================*/
create table smw_instance_link (
   id                     INT8         not null,
   app_code               VARCHAR(64)  not null,
   parent_instance_id     INT8         not null,
   child_instance_id      INT8         not null,
   parent_version_id      INT8         not null,
   child_version_id       INT8         not null,
   call_state_id          VARCHAR(128) not null,
   call_node_id           VARCHAR(128) not null,
   link_round             INT4         not null default 1,
   link_status            INT2         not null default 1,
   failure_policy         INT2         not null default 1,
   cancel_policy          INT2         not null default 1,
   depth                  INT4         not null default 1,
   correlation_id         VARCHAR(128) null,
   result_command_id      VARCHAR(128) null,
   result_json            JSONB        null,
   result_ms              INT8         null,
   creater_id             INT8         not null,
   create_ms              INT8         not null,
   updater_id             INT8         not null,
   update_ms              INT8         not null,
   constraint pk_smw_instance_link primary key (id),
   constraint uk_smw_instance_link_child unique (child_instance_id),
   constraint uk_smw_instance_link_pair_call unique (parent_instance_id, child_instance_id, call_node_id),
   constraint uk_smw_instance_link_round unique (parent_instance_id, call_node_id, link_round)
);

comment on table smw_instance_link is '父子流程调用关系：记录调用状态/节点、双方绑定版本、传播策略、深度和唯一结果回灌命令。';
comment on column smw_instance_link.id is '关联记录 ID，由 idworker 生成。';
comment on column smw_instance_link.app_code is '父流程应用域编码；跨应用调用时子实例可有独立 app_code。';
comment on column smw_instance_link.parent_instance_id is '父实例 ID。';
comment on column smw_instance_link.child_instance_id is '子实例 ID；一个子实例只归属一个父调用关联。';
comment on column smw_instance_link.parent_version_id is '父实例发起调用时绑定的定义版本 ID。';
comment on column smw_instance_link.child_version_id is '子实例实际绑定的定义版本 ID；结果追溯以该版本为准。';
comment on column smw_instance_link.call_state_id is '调用状态节点 ID。';
comment on column smw_instance_link.call_node_id is '子流程调用定义节点 ID；与父实例、轮次共同防止重复启动。';
comment on column smw_instance_link.link_round is '同一调用节点因重入产生的轮次，从 1 开始。';
comment on column smw_instance_link.link_status is '状态：1=子流程运行中，2=已完成并回灌，3=失败，4=已取消，5=超时，6=保留独立运行，7=结果已忽略。';
comment on column smw_instance_link.failure_policy is '子流程失败策略：1=失败父流程，2=忽略，3=触发补偿。';
comment on column smw_instance_link.cancel_policy is '父流程取消策略：1=取消子流程，2=补偿子流程，3=保留子流程独立运行。';
comment on column smw_instance_link.depth is '子实例相对根实例的深度，根的直接子流程为 1。';
comment on column smw_instance_link.correlation_id is '跨实例/跨应用关联 ID，用于链路追踪。';
comment on column smw_instance_link.result_command_id is '子流程结果回灌父实例的业务 command_id；非空时在 app_code 内唯一，保证结果只处理一次。';
comment on column smw_instance_link.result_json is '子流程结果或错误摘要 JSONB，按映射和脱敏策略保存。';
comment on column smw_instance_link.result_ms is '子流程结果到达时间戳，单位毫秒。';
comment on column smw_instance_link.creater_id is '创建者 ID；运行时为 0。';
comment on column smw_instance_link.create_ms is '创建时间戳，单位毫秒。';
comment on column smw_instance_link.updater_id is '最后更新者 ID。';
comment on column smw_instance_link.update_ms is '最后更新时间戳，单位毫秒。';

create index idx_smw_instance_link_parent_status on smw_instance_link (parent_instance_id, link_status, create_ms);
create index idx_smw_instance_link_call on smw_instance_link (parent_instance_id, call_node_id, link_round);
create index idx_smw_instance_link_child_version on smw_instance_link (child_version_id);
create unique index uk_smw_instance_link_active_call on smw_instance_link (parent_instance_id, call_node_id)
   where link_status in (1, 2, 5);
create unique index uk_smw_instance_link_result_command on smw_instance_link (app_code, result_command_id)
   where result_command_id is not null;

/*==============================================================*/
/* Table: smw_audit_log                                         */
/*==============================================================*/
create table smw_audit_log (
   id                     INT8         not null,
   app_code               VARCHAR(64)  not null,
   instance_id            INT8         null,
   definition_id          INT8         null,
   definition_version_id  INT8         null,
   task_id                INT8         null,
   job_id                 INT8         null,
   command_record_id      INT8         null,
   audit_category         INT2         not null,
   audit_action           VARCHAR(64)  not null,
   actor_id               INT8         not null default 0,
   actor_subject          VARCHAR(255) null,
   source                 VARCHAR(32)  not null,
   reason                 VARCHAR(2000) null,
   before_json            JSONB        null,
   after_json             JSONB        null,
   detail_json            JSONB        null,
   trace_id               VARCHAR(64)  null,
   occurred_ms            INT8         not null,
   creater_id             INT8         not null,
   create_ms              INT8         not null,
   updater_id             INT8         not null,
   update_ms              INT8         not null,
   constraint pk_smw_audit_log primary key (id)
);

comment on table smw_audit_log is '只追加审计：定义发布、任务操作、版本迁移、高危运维、跳过、补偿和清理结果。资源 ID 采用弱引用且不建外键，便于独立按保留期清理并保留历史关联。';
comment on column smw_audit_log.id is '审计记录 ID，由 idworker 生成。';
comment on column smw_audit_log.app_code is '应用域编码。';
comment on column smw_audit_log.instance_id is '关联实例 ID；允许为空或在实例清理后保留，故意不建外键。';
comment on column smw_audit_log.definition_id is '关联流程定义 ID；故意不建外键。';
comment on column smw_audit_log.definition_version_id is '关联流程版本 ID；故意不建外键。';
comment on column smw_audit_log.task_id is '关联人工任务 ID；故意不建外键。';
comment on column smw_audit_log.job_id is '关联作业 ID；故意不建外键。';
comment on column smw_audit_log.command_record_id is '关联命令记录 ID；故意不建外键。';
comment on column smw_audit_log.audit_category is '分类：1=定义，2=实例命令，3=任务，4=计时器，5=作业，6=版本迁移，7=补偿，8=子流程，9=保留清理，10=安全/权限。';
comment on column smw_audit_log.audit_action is '稳定动作码，如 PUBLISH、CLAIM、REASSIGN、MIGRATE_VERSION、RETRY_JOB、SKIP_JOB、COMPENSATE。';
comment on column smw_audit_log.actor_id is '操作人用户 ID；系统为 0。';
comment on column smw_audit_log.actor_subject is '服务主体或可信操作主体标识，用于服务间调用审计。';
comment on column smw_audit_log.source is '操作来源：api、console、nats、worker、system 等。';
comment on column smw_audit_log.reason is '操作原因，高危重试、跳过、取消、迁移和补偿按要求必填。@len 0..=2000';
comment on column smw_audit_log.before_json is '操作前主体、状态、版本或配置摘要 JSONB，敏感字段脱敏。';
comment on column smw_audit_log.after_json is '操作后主体、状态、版本或配置摘要 JSONB，敏感字段脱敏。';
comment on column smw_audit_log.detail_json is '附加审计明细或分批清理结果 JSONB。';
comment on column smw_audit_log.trace_id is '链路追踪 ID。';
comment on column smw_audit_log.occurred_ms is '操作发生时间戳，单位毫秒，也是保留期清理的主要时间列。';
comment on column smw_audit_log.creater_id is '创建者 ID，通常等于 actor_id。';
comment on column smw_audit_log.create_ms is '记录写入时间戳，单位毫秒。';
comment on column smw_audit_log.updater_id is '更新者 ID；审计只追加，固定为 0。';
comment on column smw_audit_log.update_ms is '更新时间戳；只追加记录与 create_ms 相同。';

create index idx_smw_audit_app_time on smw_audit_log (app_code, occurred_ms desc);
create index idx_smw_audit_instance_time on smw_audit_log (instance_id, occurred_ms desc);
create index idx_smw_audit_action_time on smw_audit_log (audit_category, audit_action, occurred_ms desc);
create index idx_smw_audit_actor_time on smw_audit_log (actor_id, occurred_ms desc);
create index idx_smw_audit_cleanup on smw_audit_log (occurred_ms);

/*==============================================================*/
/* Foreign keys: all update/delete actions Restrict.            */
/*                                                              */
/* definition 与 version 存在双向引用：插入定义时版本指针为空， */
/* 版本落库后再回填指针，因此这些 FK 在全部建表后统一添加。       */
/* audit_log 的资源 ID 是有意的弱引用，不建外键。               */
/*==============================================================*/
alter table smw_definition
   add constraint fk_smw_def_draft_ver foreign key (current_draft_version_id)
      references smw_definition_version (id) on delete restrict on update restrict,
   add constraint fk_smw_def_published_ver foreign key (current_published_version_id)
      references smw_definition_version (id) on delete restrict on update restrict;

alter table smw_definition_version
   add constraint fk_smw_def_version_def foreign key (definition_id)
      references smw_definition (id) on delete restrict on update restrict;

alter table smw_instance
   add constraint fk_smw_instance_def foreign key (definition_id)
      references smw_definition (id) on delete restrict on update restrict,
   add constraint fk_smw_instance_ver foreign key (definition_version_id)
      references smw_definition_version (id) on delete restrict on update restrict;

alter table smw_command
   add constraint fk_smw_command_instance foreign key (instance_id)
      references smw_instance (id) on delete restrict on update restrict;

alter table smw_state_token
   add constraint fk_smw_state_token_instance foreign key (instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_state_token_parent foreign key (parent_token_id)
      references smw_state_token (id) on delete restrict on update restrict;

alter table smw_transition
   add constraint fk_smw_transition_instance foreign key (instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_transition_version foreign key (definition_version_id)
      references smw_definition_version (id) on delete restrict on update restrict,
   add constraint fk_smw_transition_command foreign key (command_record_id)
      references smw_command (id) on delete restrict on update restrict;

alter table smw_task
   add constraint fk_smw_task_instance foreign key (instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_task_version foreign key (definition_version_id)
      references smw_definition_version (id) on delete restrict on update restrict,
   add constraint fk_smw_task_parent foreign key (parent_task_id)
      references smw_task (id) on delete restrict on update restrict;

alter table smw_task_subject
   add constraint fk_smw_task_subject_task foreign key (task_id)
      references smw_task (id) on delete restrict on update restrict;

alter table smw_timer
   add constraint fk_smw_timer_instance foreign key (instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_timer_version foreign key (definition_version_id)
      references smw_definition_version (id) on delete restrict on update restrict,
   add constraint fk_smw_timer_task foreign key (task_record_id)
      references smw_task (id) on delete restrict on update restrict;

alter table smw_job
   add constraint fk_smw_job_instance foreign key (instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_job_version foreign key (definition_version_id)
      references smw_definition_version (id) on delete restrict on update restrict,
   add constraint fk_smw_job_command foreign key (command_record_id)
      references smw_command (id) on delete restrict on update restrict,
   add constraint fk_smw_job_transition foreign key (transition_record_id)
      references smw_transition (id) on delete restrict on update restrict,
   add constraint fk_smw_job_endpoint foreign key (endpoint_record_id)
      references smw_endpoint (id) on delete restrict on update restrict,
   add constraint fk_smw_job_compensation foreign key (compensation_for_job_id)
      references smw_job (id) on delete restrict on update restrict;

alter table smw_job_attempt
   add constraint fk_smw_job_attempt_job foreign key (job_id)
      references smw_job (id) on delete restrict on update restrict;

alter table smw_instance_link
   add constraint fk_smw_link_parent foreign key (parent_instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_link_child foreign key (child_instance_id)
      references smw_instance (id) on delete restrict on update restrict,
   add constraint fk_smw_link_parent_ver foreign key (parent_version_id)
      references smw_definition_version (id) on delete restrict on update restrict,
   add constraint fk_smw_link_child_ver foreign key (child_version_id)
      references smw_definition_version (id) on delete restrict on update restrict;

/* 授权表无外键：主体来自可信身份系统，app_code/process_key 是业务编码而非
   定义主键，停用授权不应删除任何定义或身份记录。 */
create table smw_app_grant (
   id                  INT8         not null,
   app_code            VARCHAR(64)  not null,
   subject             VARCHAR(160) not null,
   grant_kind          INT2         not null default 1,
   enabled             BOOL         not null default true,
   expires_ms          INT8         null,
   granted_by          INT8         not null,
   reason              VARCHAR(500) not null,
   creater_id          INT8         not null,
   create_ms           INT8         not null,
   updater_id          INT8         not null,
   update_ms           INT8         not null,
   constraint pk_smw_app_grant primary key (id),
   constraint uk_smw_app_grant_subject unique (app_code, subject)
);
create index idx_smw_app_grant_subject_enabled on smw_app_grant (subject, enabled, app_code);

create table smw_subprocess_grant (
   id                       INT8         not null,
   caller_subject           VARCHAR(160) not null,
   source_app_code          VARCHAR(64)  not null,
   source_process_key       VARCHAR(128) not null,
   target_app_code          VARCHAR(64)  not null,
   target_process_key       VARCHAR(128) not null,
   enabled                  BOOL         not null default true,
   expires_ms               INT8         null,
   granted_by               INT8         not null,
   reason                   VARCHAR(500) not null,
   creater_id               INT8         not null,
   create_ms                INT8         not null,
   updater_id               INT8         not null,
   update_ms                INT8         not null,
   constraint pk_smw_subprocess_grant primary key (id),
   constraint uk_smw_subprocess_grant_pair unique (
      caller_subject, source_app_code, source_process_key,
      target_app_code, target_process_key
   )
);
create index idx_smw_subprocess_grant_lookup on smw_subprocess_grant (
   caller_subject, source_app_code, source_process_key,
   target_app_code, target_process_key, enabled
);

/* 长期委托规则：代理人在生效区间内可看到并办理被代理人的候选任务。
   作用域为空表示不限应用或流程；不落任务快照，按请求时刻实时判定，
   因此到期不需要回滚任务主体。 */
create table smw_delegate_rule (
   id            INT8         not null,
   delegator_id  INT8         not null,
   delegatee_id  INT8         not null,
   app_code      VARCHAR(64)  null,
   process_key   VARCHAR(128) null,
   start_ms      INT8         not null,
   end_ms        INT8         not null,
   enabled       BOOL         not null default true,
   reason        VARCHAR(500) not null,
   creater_id    INT8         not null,
   create_ms     INT8         not null,
   updater_id    INT8         not null,
   update_ms     INT8         not null,
   constraint pk_smw_delegate_rule primary key (id),
   constraint ck_smw_delegate_rule_range check (end_ms > start_ms),
   constraint ck_smw_delegate_rule_not_self check (delegator_id <> delegatee_id)
);
comment on table smw_delegate_rule is '长期委托规则：被代理人在生效区间内把候选任务授权给代理人查看与办理；不修改任务主体。';
comment on column smw_delegate_rule.delegator_id is '被代理人用户 ID，任务候选主体为 user:<delegator_id>。';
comment on column smw_delegate_rule.delegatee_id is '代理人用户 ID，只有本人可作为代理方。';
comment on column smw_delegate_rule.app_code is '限定的业务应用域；为空表示不限应用。';
comment on column smw_delegate_rule.process_key is '限定的流程标识；为空表示不限流程。@len 0..=128';
comment on column smw_delegate_rule.start_ms is '生效开始时间戳（毫秒），包含该时刻。';
comment on column smw_delegate_rule.end_ms is '生效结束时间戳（毫秒），不包含该时刻。';
comment on column smw_delegate_rule.enabled is '是否启用；停用保留记录供审计。';
comment on column smw_delegate_rule.reason is '委托原因，供审计。@len 1..=500';
create unique index uk_smw_delegate_rule_scope on smw_delegate_rule (
   delegator_id, delegatee_id, coalesce(app_code, ''), coalesce(process_key, '')
);
create index idx_smw_delegate_rule_delegatee on smw_delegate_rule (
   delegatee_id, enabled, start_ms, end_ms
);
