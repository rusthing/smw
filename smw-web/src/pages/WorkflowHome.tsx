import { Card, Space, Tag, Typography } from 'antd';

export default function WorkflowHome() {
  return (
    <Card>
      <Space direction="vertical" size="middle">
        <Typography.Title level={3}>状态机工作流引擎</Typography.Title>
        <Typography.Paragraph type="secondary">
          工程骨架已就绪。流程建模、实例运行、人工任务和运维页面将按实施计划逐步接入。
        </Typography.Paragraph>
        <Space wrap>
          <Tag color="blue">Statechart</Tag>
          <Tag>不可变版本</Tag>
          <Tag>命令幂等</Tag>
          <Tag>可靠动作</Tag>
          <Tag>审计追踪</Tag>
        </Space>
      </Space>
    </Card>
  );
}
