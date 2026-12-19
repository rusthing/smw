
import { Badge, Panel } from '@/components/ui/primitives';

export default function WorkflowHome() {
  return (
    <Panel>
      <div className="flex flex-col gap-4">
        <h2>状态机工作流引擎</h2>
        <p className="text-muted">
          工程骨架已就绪。流程建模、实例运行、人工任务和运维页面将按实施计划逐步接入。
        </p>
        <div className="flex flex-row flex-wrap gap-2">
          <Badge tone="info">Statechart</Badge>
          <Badge tone="neutral">不可变版本</Badge>
          <Badge tone="neutral">命令幂等</Badge>
          <Badge tone="neutral">可靠动作</Badge>
          <Badge tone="neutral">审计追踪</Badge>
        </div>
      </div>
    </Panel>
  );
}
