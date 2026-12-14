/* 可信应用域与跨应用子流程授权。只新增表，不修改已发布基线。 */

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

comment on table smw_app_grant is '用户/角色/组织/服务主体到 SMW 业务 app_code 的可信白名单；功能 URN 权限与数据域权限是两个独立维度。';
comment on column smw_app_grant.subject is '规范化可信主体，如 user:1、role:2、org:3、service:order-worker。';
comment on column smw_app_grant.grant_kind is '授权类型：1=用户/角色/组织数据域，2=服务调用主体。';
comment on column smw_app_grant.expires_ms is '可选到期时间（毫秒）；为空表示不过期。';
comment on column smw_app_grant.reason is '授权或停用原因，供审计。';

create index idx_smw_app_grant_subject_enabled
   on smw_app_grant (subject, enabled, app_code);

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

comment on table smw_subprocess_grant is '跨应用子流程服务主体白名单：限定调用方、源流程和目标流程；不使用全局放开开关。';
comment on column smw_subprocess_grant.caller_subject is '发起父流程的可信服务主体；用户发起时为 user:<id>，系统扫描使用 service:smw-runtime。';
comment on column smw_subprocess_grant.source_process_key is '父流程 process_key；支持 * 表示该源应用下全部流程。';
comment on column smw_subprocess_grant.target_process_key is '目标子流程 process_key；支持 * 表示目标应用下全部流程。';

create index idx_smw_subprocess_grant_lookup
   on smw_subprocess_grant (
      caller_subject, source_app_code, source_process_key,
      target_app_code, target_process_key, enabled
   );
