/* 长期委托规则。只新增表，不修改已发布基线；委托不改写任务主体，
   按请求时刻实时判定生效，因此到期无需回滚任务。 */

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

/* 空作用域也要唯一：coalesce 成空串后参与唯一索引，避免同一对委托人在
   同一作用域重复插入多条互相冲突的规则。 */
create unique index uk_smw_delegate_rule_scope on smw_delegate_rule (
   delegator_id, delegatee_id, coalesce(app_code, ''), coalesce(process_key, '')
);

create index idx_smw_delegate_rule_delegatee on smw_delegate_rule (
   delegatee_id, enabled, start_ms, end_ms
);
