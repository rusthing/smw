import { useState } from 'react';
import { Button, Checkbox, Popover, Segmented, Space, Tooltip, Typography } from 'antd';
import {
  FullscreenExitOutlined, FullscreenOutlined,
  ReloadOutlined, SettingOutlined,
} from '@ant-design/icons';
import { moveColumn, toggleHidden, type TableDensity, type TablePrefs } from './tablePrefs';
import type { SmwColumnMeta } from './useSmwTablePrefs';

export interface SmwTableToolsProps {
  columns: SmwColumnMeta[];
  prefs: TablePrefs;
  onChange: (next: TablePrefs) => void;
  onDensity: (density: TableDensity) => void;
  onReset: () => void;
  onRefresh: () => void;
  refreshing?: boolean;
  fullscreen: boolean;
  onFullscreen: (open: boolean) => void;
}

export function SmwTableTools({
  columns, prefs, onChange, onDensity, onReset, onRefresh, refreshing, fullscreen, onFullscreen,
}: SmwTableToolsProps) {
  const [dragKey, setDragKey] = useState<string>();
  const hidden = new Set(prefs.hidden);
  const content = <div className="smw-column-settings" onClick={(event) => event.stopPropagation()}>
    <Typography.Text type="secondary">显示 / 隐藏与拖动排序</Typography.Text>
    <div className="smw-column-list">
      {columns.map((column) => <div
        key={column.key}
        draggable
        onDragStart={() => setDragKey(column.key)}
        onDragOver={(event) => event.preventDefault()}
        onDrop={() => {
          if (dragKey) onChange({ ...prefs, order: moveColumn(prefs.order, columns, dragKey, column.key) });
          setDragKey(undefined);
        }}
        className="smw-column-row"
      >
        <span className="smw-column-grip" aria-hidden="true">⠿</span>
        <Checkbox
          checked={!hidden.has(column.key)}
          onChange={(event) => onChange({ ...prefs, hidden: toggleHidden(prefs.hidden, column.key, event.target.checked) })}
        >{column.label}</Checkbox>
      </div>)}
    </div>
    <Space>
      <Button size="small" onClick={onReset}>恢复默认列</Button>
      <Typography.Text type="secondary">双击表头右边框可恢复列宽</Typography.Text>
    </Space>
  </div>;

  return <Space size={2} wrap className="smw-table-tools">
    <Tooltip title="刷新">
      <Button type="text" size="small" aria-label="刷新表格" icon={<ReloadOutlined spin={refreshing} />} onClick={onRefresh} />
    </Tooltip>
    <Segmented
      size="small"
      value={prefs.density}
      onChange={(value) => onDensity(value as TableDensity)}
      options={[
        { value: 'default', label: '默认' },
        { value: 'middle', label: '中等' },
        { value: 'compact', label: '紧凑' },
      ]}
    />
    <Popover content={content} title="列设置" trigger="click" placement="bottomRight" destroyOnHidden>
      <Button type="text" size="small" aria-label="列设置" icon={<SettingOutlined />} />
    </Popover>
    <Tooltip title={fullscreen ? '退出全屏' : '全屏'}>
      <Button
        type="text" size="small" aria-label={fullscreen ? '退出全屏' : '表格全屏'}
        icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
        onClick={() => onFullscreen(!fullscreen)}
      />
    </Tooltip>
  </Space>;
}
