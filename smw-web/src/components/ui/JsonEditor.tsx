/**
 * # JSON 编辑器（全站唯一实现）
 *
 * 有些列存的是 JSON 文本（连接器配置、匹配器、算子参数……），变体多到做不成固定表单，
 * 只能给文本框。但固定表单本来免费提供的东西必须补上：
 *
 * 1. **即时合法性**——服务端只会在保存时回一句「JSON 解析失败」，这里当场标出来，
 *    省一次往返；提示要说怎么办（「检查逗号与引号」），不是只说「错了」；
 * 2. **格式化**——写成一行的 JSON 在详情里没法看，一键整理缩进，不改内容；
 * 3. **模板**——`type` 这类 tag 字段错一个大小写要到渲染时才炸，给点一下填入，
 *    并支持撤销回填之前的内容（不是清空——用户往往已经写了一部分）。
 *
 * 组件受控（`value` / `onChange`），可直接放进 `Form.Item`。母版统一用 kit 原语，
 * 不走 compat 的 antd 形状——新代码不该再引入旧调用面。
 */
import { useMemo, useState, type TextareaHTMLAttributes } from "react";
import { Button, Textarea } from "@/components/ui/primitives";
import { prettyJson, validateJson } from "@/lib/json";

export interface JsonTemplate {
  label: string;
  json: string;
  hint?: string;
}

type NativeProps = Pick<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "id" | "aria-describedby" | "aria-required" | "name"
>;

export interface JsonEditorProps extends NativeProps {
  value?: string;
  onChange?: (value: string) => void;
  rows?: number;
  placeholder?: string;
  /** 必填：空文本按不合法处理（配置类字段用） */
  required?: boolean;
  /** 可点击填入的模板 */
  templates?: JsonTemplate[];
  className?: string;
  /** 编辑器下方常驻提示，默认「留空表示不配置」 */
  hint?: string;
}

export function JsonEditor({
  value = "",
  onChange,
  rows = 8,
  placeholder,
  required = false,
  templates,
  className,
  hint,
  ...native
}: JsonEditorProps) {
  // 未动过不报错，避免一打开表单就红一片
  const [touched, setTouched] = useState(false);
  // 填入模板后记下原值，撤销要能回到「填之前」而不是清空
  const [replaced, setReplaced] = useState<{ label: string; previous: string } | null>(null);

  const error = useMemo(() => {
    if (!value.trim()) return required ? "不能为空" : null;
    return validateJson(value);
  }, [required, value]);

  const showError = touched && error;

  const format = () => {
    setTouched(true);
    if (error) return;
    onChange?.(prettyJson(value));
  };

  return (
    <div className={className}>
      <div className="relative">
        <Textarea
          {...native}
          className={showError ? "!border-danger" : undefined}
          style={{ minHeight: rows * 22 }}
          aria-invalid={showError ? true : undefined}
          value={value}
          rows={rows}
          spellCheck={false}
          placeholder={placeholder}
          onChange={(event) => onChange?.(event.target.value)}
          onBlur={() => setTouched(true)}
        />
        <div className="mt-1 flex min-h-6 items-center justify-between gap-2">
          <span
            className={showError ? "text-[11.5px] font-medium text-danger" : "text-[11.5px] text-muted"}
            role={showError ? "status" : undefined}
          >
            {showError ? `JSON 语法错误 · ${error}，检查逗号与引号` : (hint ?? "留空表示不配置")}
          </span>
          <Button size="xs" variant="ghost" onClick={format} disabled={!value.trim()}>
            格式化
          </Button>
        </div>
      </div>

      {replaced && (
        <div className="mt-1 flex items-center gap-2 text-[11.5px] text-muted" role="status">
          <span>已填入「{replaced.label}」</span>
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[11px] text-muted underline-offset-2 transition-colors hover:bg-surface-hover hover:text-ink hover:underline"
            onClick={() => {
              onChange?.(replaced.previous);
              setReplaced(null);
            }}
          >
            撤销
          </button>
        </div>
      )}

      {templates && templates.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted">模板</span>
          {templates.map((template) => (
            <button
              key={template.label}
              type="button"
              title={template.hint ?? `填入「${template.label}」模板`}
              className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition-colors hover:border-line-strong hover:bg-surface-hover hover:text-ink"
              onClick={() => {
                setTouched(false);
                setReplaced({ label: template.label, previous: value });
                onChange?.(prettyJson(template.json));
              }}
            >
              {template.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
