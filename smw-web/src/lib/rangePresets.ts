import dayjs, { type Dayjs } from 'dayjs'

/**
 * 时间范围筛选的统一快捷项。
 *
 * 与 adm 系各端的 DateRangePicker 保持同一套口径（相对现在的半小时 / 1 / 2 / 3 / 6 / 12 小时，
 * 以及今天 / 昨天 / 近 7 天 / 近 30 天 / 本月 / 上月），
 * smw 用 antd，直接把这份列表交给 `DatePicker.RangePicker` 的 `presets`，交互与其它端一致。
 * `value` 写成函数：区间在点选时才算，面板开久了也不会把「今天」算成昨天。
 */
export const RANGE_PRESETS: Array<{ label: string; value: () => [Dayjs, Dayjs] }> = [
  // 相对现在：终点一律是点选那一刻，追查类查询（最近半小时出了什么）第一步就用到
  { label: '半小时', value: () => [dayjs().subtract(30, 'minute'), dayjs()] },
  { label: '1 小时', value: () => [dayjs().subtract(1, 'hour'), dayjs()] },
  { label: '2 小时', value: () => [dayjs().subtract(2, 'hour'), dayjs()] },
  { label: '3 小时', value: () => [dayjs().subtract(3, 'hour'), dayjs()] },
  { label: '6 小时', value: () => [dayjs().subtract(6, 'hour'), dayjs()] },
  { label: '12 小时', value: () => [dayjs().subtract(12, 'hour'), dayjs()] },
  { label: '今天', value: () => [dayjs().startOf('day'), dayjs()] },
  {
    label: '昨天',
    value: () => [dayjs().subtract(1, 'day').startOf('day'), dayjs().subtract(1, 'day').endOf('day')],
  },
  { label: '近 7 天', value: () => [dayjs().subtract(6, 'day').startOf('day'), dayjs()] },
  { label: '近 30 天', value: () => [dayjs().subtract(29, 'day').startOf('day'), dayjs()] },
  { label: '本月', value: () => [dayjs().startOf('month'), dayjs()] },
  {
    label: '上月',
    value: () => [dayjs().startOf('month').subtract(1, 'month'), dayjs().startOf('month').subtract(1, 'day').endOf('day')],
  },
]
