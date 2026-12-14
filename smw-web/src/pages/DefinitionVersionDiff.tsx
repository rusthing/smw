import { useState } from 'react';
import { App, Button, Card, Col, Empty, Row, Select, Space, Tag, Typography } from 'antd';
import { SwapOutlined } from '@ant-design/icons';
import { workflowApi } from '../api/workflow';
import type { DefinitionVersion } from '../api/types';

interface DefinitionDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/** 选择两个已发布/草稿版本，按稳定资源 ID 比较；不比较画布坐标。 */
export default function DefinitionVersionDiff({ appCode, definitionId, versions }: {
  appCode: string;
  definitionId: string;
  versions: DefinitionVersion[];
}) {
  const { message } = App.useApp();
  const [oldId, setOldId] = useState<string>();
  const [newId, setNewId] = useState<string>();
  const [diff, setDiff] = useState<DefinitionDiff>();
  const [loading, setLoading] = useState(false);

  const options = versions.map((version) => ({ value: version.id, label: `v${version.version_no}（${version.version_status === 1 ? '已发布' : '草稿'}）` }));
  const run = async () => {
    if (!oldId || !newId || oldId === newId) {
      message.warning('请选择两个不同版本');
      return;
    }
    setLoading(true);
    try {
      const [oldDetail, newDetail] = await Promise.all([
        workflowApi.versionDetail(appCode, oldId),
        workflowApi.versionDetail(appCode, newId),
      ]);
      setDiff(await workflowApi.diff(oldDetail.definition, newDetail.definition) as DefinitionDiff);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  return <Card size="small" title="版本差异" extra={<Space>
    <Select size="small" placeholder="旧版本" style={{ width: 130 }} options={options} value={oldId} onChange={setOldId} />
    <SwapOutlined />
    <Select size="small" placeholder="新版本" style={{ width: 130 }} options={options} value={newId} onChange={setNewId} />
    <Button size="small" type="primary" loading={loading} onClick={() => void run()}>比较</Button>
  </Space>}>
    {!diff ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择版本后比较节点、转移、任务、计时器、动作和子流程" /> : <Row gutter={12}>
      <DiffColumn title="新增" items={diff.added} color="green" />
      <DiffColumn title="删除" items={diff.removed} color="red" />
      <DiffColumn title="修改" items={diff.changed} color="blue" />
      {diff.added.length + diff.removed.length + diff.changed.length === 0 && <Typography.Text type="secondary">两个版本的可执行定义相同（画布坐标不参与比较）。</Typography.Text>}
    </Row>}
    <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0 }}>
      当前定义 ID：<Typography.Text code>{definitionId}</Typography.Text>；迁移运行中实例前请先在实例详情执行 dry-run。
    </Typography.Paragraph>
  </Card>;
}

function DiffColumn({ title, items, color }: { title: string; items: string[]; color: string }) {
  return <Col span={8}>
    <Typography.Text strong>{title}（{items.length}）</Typography.Text>
    <div className="smw-diff-list">
      {items.length === 0 ? <Typography.Text type="secondary">无</Typography.Text> : items.map((item) => <Tag key={item} color={color} className="smw-diff-tag">{item}</Tag>)}
    </div>
  </Col>;
}
