import {
  ApartmentOutlined, AuditOutlined, DeploymentUnitOutlined,
  ProfileOutlined, SafetyCertificateOutlined, ToolOutlined, UnorderedListOutlined,
} from '@ant-design/icons';
import { Layout, Menu, Typography } from 'antd';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';

const { Sider, Header, Content } = Layout;

export const NAV_ITEMS = [
  { key: '/tasks', icon: <UnorderedListOutlined />, label: '待办中心', title: '人工任务与审批' },
  { key: '/instances', icon: <ProfileOutlined />, label: '实例中心', title: '流程实例' },
  { key: '/definitions', icon: <DeploymentUnitOutlined />, label: '流程定义', title: '流程定义与发布' },
  { key: '/ops', icon: <ToolOutlined />, label: '运维中心', title: '作业、租约与实例健康巡检' },
  { key: '/audit', icon: <AuditOutlined />, label: '审计日志', title: '只追加的工作流审计记录' },
  { key: '/authz', icon: <SafetyCertificateOutlined />, label: '域授权', title: '应用数据域与跨应用子流程白名单' },
];

export default function AppLayout() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const selected = NAV_ITEMS.find((item) => pathname.startsWith(item.key))?.key ?? '/instances';
  const title = NAV_ITEMS.find((item) => item.key === selected)?.title ?? '状态机工作流';

  return (
    <Layout className="smw-shell">
      <Sider width={220} theme="light" className="smw-sider">
        <div className="smw-brand"><ApartmentOutlined /><span>状态机工作流</span></div>
        <Menu mode="inline" selectedKeys={[selected]} items={NAV_ITEMS} onClick={({ key }) => navigate(key)} />
      </Sider>
      <Layout>
        <Header className="smw-header"><Typography.Title level={4}>{title}</Typography.Title></Header>
        <Content className="smw-content"><Outlet /></Content>
      </Layout>
    </Layout>
  );
}
