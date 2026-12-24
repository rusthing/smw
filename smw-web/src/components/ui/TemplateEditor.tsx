/**
 * # 通用模板编辑器
 *
 * 把一个完整模板拆成「模板类型」+「正文」两段来编辑，保存时再合并回
 * `@engine: <name>\n<body>` 的格式。支持语法高亮与保留占位符的 JSON 格式化，
 * 不依赖任何重型编辑器库。
 *
 * 组件是受控的（`value` / `onChange`），可以直接放进 `Form.Item`；只处理模板
 * 类型与正文，不内置启用/禁用、允许模拟等状态开关（这类状态在外层列表操作）。
 *
 * 全站唯一实现（kit）：以前 alarm-web 与 msg-web 各带一份，还要人工保持同步；
 * 现在纯逻辑在 `@/lib/template-editor`，视觉与交互只有这一处。
 */

import { Button, Badge } from "@/components/ui/primitives";
import { OptionButtons } from "./OptionButtons";
import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, ChangeEvent } from 'react';
import {
  DEFAULT_ENGINE,
  DEFAULT_TEMPLATE_TYPES,
  formatTemplateJson,
  looksLikeJson,
  mergeTemplate,
  resolveTypeOptions,
  splitTemplate,
  tokenizeTemplate,
} from "@/lib/template-editor";
import type { TemplateTokenKind, TemplateTypeOption } from "@/lib/template-editor";

/** 等宽字体走 design token（`font-mono`），不再靠各端的 `.xxx-json-editor` 类。 */
const MONO_CLASS = "font-mono";
const LINE_HEIGHT = 20;
const PADDING = 8;

/** 亮色下的语法高亮：深紫/深青在白底上清晰 */
const TOKEN_STYLE_LIGHT: Record<TemplateTokenKind, CSSProperties> = {
  text: {},
  variable: { color: '#7c3aed', background: 'rgba(124, 58, 237, 0.10)', borderRadius: 2 },
  filter: { color: '#0f766e' },
  tag: { color: '#b45309', background: 'rgba(180, 83, 9, 0.10)', borderRadius: 2 },
  comment: { color: '#8c8c8c', fontStyle: 'italic' },
  'json-key': { color: '#1d4ed8' },
  'json-string': { color: '#047857' },
  'json-number': { color: '#b45309' },
  'json-literal': { color: '#c2410c' },
  'json-punct': { color: '#6b7280' },
};

/** 暗色下的语法高亮：同色系提亮，否则深蓝/深青在深底上几乎看不见 */
const TOKEN_STYLE_DARK: Record<TemplateTokenKind, CSSProperties> = {
  text: {},
  variable: { color: '#c4b5fd', background: 'rgba(167, 139, 250, 0.16)', borderRadius: 2 },
  filter: { color: '#5eead4' },
  tag: { color: '#fcd34d', background: 'rgba(245, 158, 11, 0.16)', borderRadius: 2 },
  comment: { color: '#8c8c8c', fontStyle: 'italic' },
  'json-key': { color: '#93c5fd' },
  'json-string': { color: '#6ee7b7' },
  'json-number': { color: '#fcd34d' },
  'json-literal': { color: '#fdba74' },
  'json-punct': { color: '#9ca3af' },
};

export interface TemplateEditorProps {
  /** 传给内部 textarea，供 Form.Item 的 label 关联 */
  id?: string;
  /** 完整模板（含首行声明）；`null` 表示未配置（用户点了「清空」） */
  value?: string | null;
  onChange?: (value: string) => void;
  /** 类型列表可扩展；默认 robotech / minijinja */
  types?: TemplateTypeOption[];
  readOnly?: boolean;
  /** 正文区行数 */
  rows?: number;
  placeholder?: string;
  /** 完整模板的最大长度（含首行）；正文输入上限会自动扣掉首行 */
  maxLength?: number;
  showCount?: boolean;
  /** auto：无首行的 robotech 模板保持无首行；always：总是写首行 */
  headerMode?: 'auto' | 'always';
  /** 是否展示 JSON 格式化按钮（默认展示，仅正文看起来像 JSON 时出现） */
  allowJsonFormat?: boolean;
  /** 已知这是 JSON 模板：即使正文为空也展示格式化按钮 */
  isJsonTemplate?: boolean;
  /** 是否展示当前类型的说明 */
  showTypeHelp?: boolean;
}

export default function TemplateEditor({
  id,
  value,
  onChange,
  types,
  readOnly = false,
  rows = 4,
  placeholder,
  maxLength,
  showCount = false,
  headerMode = 'auto',
  allowJsonFormat = true,
  isJsonTemplate = false,
  showTypeHelp = true,
}: TemplateEditorProps) {
  const parts = splitTemplate(value);
  const options = useMemo(() => resolveTypeOptions(parts.engine, types), [parts.engine, types]);
  const current = options.find((item) => item.value === parts.engine);
  const tokens = useMemo(
    () => tokenizeTemplate(parts.body, parts.engine),
    [parts.body, parts.engine],
  );
  const [focused, setFocused] = useState(false);
  const [formatError, setFormatError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const dark = false;
  const tokenStyle = dark ? TOKEN_STYLE_DARK : TOKEN_STYLE_LIGHT;

  const emitHeader =
    headerMode === 'always' || parts.hadHeader || parts.engine !== DEFAULT_ENGINE;
  const headerLength = emitHeader ? `@engine: ${parts.engine}${parts.separator}`.length : 0;
  const totalLength = headerLength + parts.body.length;
  const bodyMaxLength = maxLength === undefined ? undefined : Math.max(0, maxLength - headerLength);
  const mergeOptions = { hadHeader: parts.hadHeader, separator: parts.separator, headerMode };
  const jsonLike = looksLikeJson(parts.body);
  const showJsonFormat = allowJsonFormat && (isJsonTemplate || jsonLike);
  const knownType = (types ?? DEFAULT_TEMPLATE_TYPES).some((item) => item.value === parts.engine);

  const emit = (engine: string, body: string) => {
    setFormatError(null);
    onChange?.(mergeTemplate(engine, body, mergeOptions));
  };

  const handleFormat = () => {
    const result = formatTemplateJson(parts.body, parts.engine);
    if (!result.ok) {
      setFormatError(result.error);
      return;
    }
    emit(parts.engine, result.text);
  };

  /** 高亮层与输入层共用滚动位置 */
  const syncScroll = () => {
    const textarea = textareaRef.current;
    const pre = preRef.current;
    if (!textarea || !pre) {
      return;
    }
    pre.scrollTop = textarea.scrollTop;
    pre.scrollLeft = textarea.scrollLeft;
  };

  const textareaHeight = rows * LINE_HEIGHT + PADDING * 2;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="text-[12.5px] font-medium text-ink-soft">模板类型</span>
        <OptionButtons<string>
          ariaLabel="模板类型"
          value={parts.engine}
          disabled={readOnly}
          onChange={(next) => {
            if (next !== undefined) emit(next, parts.body);
          }}
          options={options.map((item) => ({ value: item.value, label: item.label }))}
        />
        <Badge mono tone={parts.engine === 'minijinja' ? 'info' : 'neutral'}>
          @engine: {parts.engine}
        </Badge>
        {!knownType && <Badge tone="warn">未登记引擎</Badge>}
        {readOnly && <Badge>只读</Badge>}
      </div>

      {showTypeHelp && current && (
        <div className="text-[12.5px] leading-relaxed text-muted">
          <div>{current.description}</div>
          {current.syntax && (
            <div className="mt-0.5">
              <code className="msg-mono rounded bg-sunken px-1 py-0.5 text-[12.5px]">{current.syntax}</code>
            </div>
          )}
        </div>
      )}

      <div
        style={{
          position: 'relative',
          border: `1px solid ${focused ? 'var(--color-accent)' : 'var(--color-line-strong)'}`,
          borderRadius: 8,
          background: readOnly ? 'var(--color-sunken)' : 'var(--color-surface)',
          boxShadow: focused ? '0 0 0 2px color-mix(in srgb, var(--color-accent) 15%, transparent)' : 'none',
          transition: 'border-color 0.2s, box-shadow 0.2s',
        }}
      >
        <pre
          ref={preRef}
          aria-hidden
          className={MONO_CLASS}
          style={{
            position: 'absolute',
            inset: 0,
            margin: 0,
            padding: PADDING,
            lineHeight: `${LINE_HEIGHT}px`,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            overflow: 'hidden',
            pointerEvents: 'none',
            color: 'var(--color-ink)',
            tabSize: 2,
          }}
        >
          {tokens.map((token, index) => (
            <span key={index} style={tokenStyle[token.kind]}>
              {token.text}
            </span>
          ))}
        </pre>
        <textarea
          id={id}
          ref={textareaRef}
          value={parts.body}
          readOnly={readOnly}
          spellCheck={false}
          placeholder={placeholder}
          aria-label="模板正文"
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
            emit(parts.engine, event.target.value)
          }
          onScroll={syncScroll}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          maxLength={bodyMaxLength}
          className={MONO_CLASS}
          style={{
            position: 'relative',
            zIndex: 1,
            display: 'block',
            width: '100%',
            height: textareaHeight,
            margin: 0,
            padding: PADDING,
            lineHeight: `${LINE_HEIGHT}px`,
            border: 'none',
            outline: 'none',
            resize: 'vertical',
            background: 'transparent',
            color: 'transparent',
            WebkitTextFillColor: 'transparent',
            caretColor: 'var(--color-ink)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            overflow: 'auto',
            tabSize: 2,
          }}
        />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {showJsonFormat && (
          <Button size="xs" disabled={readOnly} onClick={handleFormat}>
            格式化 JSON
          </Button>
        )}
        {formatError ? (
          <span className="text-[12.5px] leading-relaxed text-danger">{formatError}</span>
        ) : (
          (isJsonTemplate || jsonLike) &&
          !readOnly && (
            <span className="text-[12.5px] text-muted">占位符会原样保留</span>
          )
        )}
        <span style={{ marginLeft: 'auto' }} />
        {showCount && maxLength !== undefined && (
          <span className={totalLength > maxLength ? 'text-[12.5px] text-danger' : 'text-[12.5px] text-muted'}>
            {totalLength} / {maxLength}
          </span>
        )}
      </div>
    </div>
  );
}
