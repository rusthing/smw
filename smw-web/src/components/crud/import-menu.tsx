import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, ChevronDown, CircleAlert, Download, FileSpreadsheet, Loader2, Upload } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { Modal, overlayPortalTarget, useToastOptional } from "@/components/ui/overlay";
import { cn } from "@/lib/utils";
import {
  buildImportColumnJson,
  downloadImportErrors,
  downloadImportTemplate,
  fetchImportRunStatus,
  importFormatOf,
  previewImport,
  runImport,
  uploadImportFile,
  type ImportFileFormat,
  type ImportPreviewVo,
  type ImportRunStatusVo,
  type ListImportConfig,
} from "@/lib/list-import";

/** 轮询导入进度的间隔：IEH 一批几十行，秒级刷新即可看到进展。 */
const POLL_INTERVAL_MS = 800;

function countOf(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * 列表工具栏的「导入」紧凑下拉：与「导出」同属工具条图标语言，**只有图标 + 下拉箭头，
 * 不带文字**（文字进 `aria-label` / `title`，菜单项里写清含义）。
 *
 * 菜单两项：下载导入模板（Excel 表头，按列填写）、导入数据…（选文件 → IEH 解析校验
 * 预览 → 确认后写入目标服务的新增接口 → 进度与失败明细）。整条链路走 adm 的
 * `/adm/import/*` 代理，经 IEH 数据面导入能力，逐行转发到业务服务既有的新增接口。
 */
export function ImportMenu({
  config,
  onImported,
}: {
  config: ListImportConfig;
  onImported?: () => void;
}) {
  const toast = useToastOptional();
  const [open, setOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [templating, setTemplating] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !menuRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const menuHeight = menuRef.current.offsetHeight;
    const menuWidth = menuRef.current.offsetWidth;
    const below = window.innerHeight - rect.bottom;
    const top = below >= menuHeight + 12 ? rect.bottom + 4 : Math.max(8, rect.top - menuHeight - 4);
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    setPosition({ top, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[0]?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      const items = itemRefs.current.filter((item): item is HTMLButtonElement => Boolean(item));
      if (items.length === 0) return;
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[currentIndex < 0 ? 0 : (currentIndex + 1) % items.length].focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[currentIndex <= 0 ? items.length - 1 : currentIndex - 1].focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0].focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1].focus();
      }
    };
    const onScroll = () => setOpen(false);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);

  const busy = templating;
  const downloadTemplate = async () => {
    if (templating) return;
    setOpen(false);
    setTemplating(true);
    try {
      const name = await downloadImportTemplate(config.columns, "xlsx");
      toast?.success(`已下载「${name}」`, "按模板表头逐列填写后再导入");
    } catch (error) {
      toast?.error("下载导入模板失败", error instanceof Error ? error.message : "请稍后重试");
    } finally {
      setTemplating(false);
    }
  };
  const openDialog = () => {
    setOpen(false);
    setDialogOpen(true);
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={busy ? "正在下载导入模板" : "导入"}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "inline-flex h-7 select-none items-center gap-0.5 rounded-md border border-transparent px-1 text-ink-soft transition-colors",
          "hover:bg-sunken disabled:cursor-wait disabled:opacity-60",
          open && "bg-sunken text-ink",
        )}
        title={busy ? "正在下载导入模板" : `导入${config.title}`}
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
        <ChevronDown size={10} className="opacity-55" aria-hidden />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={`导入${config.title}`}
            style={{ top: position.top, left: position.left }}
            className="fixed z-[80] min-w-[210px] rounded-lg border border-line bg-surface p-1 shadow-lg"
          >
            <button
              ref={(element) => {
                itemRefs.current[0] = element;
              }}
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:ring-2 focus-visible:ring-accent/50"
              onClick={() => void downloadTemplate()}
            >
              <FileSpreadsheet size={14} />
              <span className="inline-flex flex-col leading-tight">
                <span>下载导入模板</span>
                <span className="text-[11px] text-muted">Excel 表头，按列填写</span>
              </span>
            </button>
            <button
              ref={(element) => {
                itemRefs.current[1] = element;
              }}
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:ring-2 focus-visible:ring-accent/50"
              onClick={openDialog}
            >
              <Upload size={14} />
              <span className="inline-flex flex-col leading-tight">
                <span>导入数据…</span>
                <span className="text-[11px] text-muted">支持 Excel / CSV，先校验再写入</span>
              </span>
            </button>
          </div>,
          overlayPortalTarget(),
        )}
      <ImportDialog
        open={dialogOpen}
        config={config}
        onClose={() => setDialogOpen(false)}
        onImported={onImported}
      />
    </>
  );
}

/**
 * 导入弹窗：选文件（点击或拖入）→ 上传并预览校验 → 开始导入 → 进度 / 结果 → 下载错误明细。
 * 弹窗关闭后已发起的导入仍在后台执行，轮询结束时照样提示结果并刷新列表。
 */
function ImportDialog({
  open,
  config,
  onClose,
  onImported,
}: {
  open: boolean;
  config: ListImportConfig;
  onClose: () => void;
  onImported?: () => void;
}) {
  const toast = useToastOptional();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const importedRef = useRef(onImported);
  importedRef.current = onImported;

  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState<ImportFileFormat>("xlsx");
  const [fileId, setFileId] = useState("");
  const [preview, setPreview] = useState<ImportPreviewVo | null>(null);
  const [busy, setBusy] = useState<"preparing" | "starting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [status, setStatus] = useState<ImportRunStatusVo | null>(null);
  const [templating, setTemplating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadSeqRef = useRef(0);

  const reset = () => {
    uploadSeqRef.current += 1;
    setFile(null);
    setFormat("xlsx");
    setFileId("");
    setPreview(null);
    setBusy(null);
    setError(null);
    setRunId(null);
    setStatus(null);
    setDragOver(false);
  };

  useEffect(() => {
    if (open) reset();
  }, [open]);

  // 发起成功后轮询执行状态，直到终态（0 运行中 / 1 成功 / 2 部分成功 / 3 失败）。
  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const next = await fetchImportRunStatus(runId);
        if (cancelled) return;
        setStatus(next);
        if (next.status === 0) {
          timer = window.setTimeout(() => void tick(), POLL_INTERVAL_MS);
          return;
        }
        const ok = countOf(next.successRows);
        const bad = countOf(next.failedRows);
        if (next.status === 1) {
          toastRef.current?.success("导入完成", `成功导入 ${ok} 行`);
        } else if (next.status === 2) {
          toastRef.current?.success("部分导入成功", `成功 ${ok} 行，失败 ${bad} 行，可下载错误明细查看原因`);
        } else {
          toastRef.current?.error("导入失败", next.errorMsg || "请核对文件内容后重试");
        }
        if (ok > 0) importedRef.current?.();
      } catch {
        if (cancelled) return;
        // 状态查询失败不打断导入：放慢节奏继续问，直到拿到终态。
        timer = window.setTimeout(() => void tick(), POLL_INTERVAL_MS * 2);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [runId]);

  const pickFile = async (picked: File) => {
    const nextFormat = importFormatOf(picked.name);
    if (!nextFormat) {
      setError("只支持 .xlsx 或 .csv 文件");
      return;
    }
    const seq = uploadSeqRef.current + 1;
    uploadSeqRef.current = seq;
    setFile(picked);
    setFormat(nextFormat);
    setFileId("");
    setPreview(null);
    setError(null);
    setRunId(null);
    setStatus(null);
    setBusy("preparing");
    try {
      const uploaded = await uploadImportFile(picked);
      if (uploadSeqRef.current !== seq) return;
      setFileId(uploaded.fileId);
      const result = await previewImport({
        fileId: uploaded.fileId,
        format: nextFormat,
        columnJson: buildImportColumnJson(config.columns),
      });
      if (uploadSeqRef.current !== seq) return;
      setPreview(result);
    } catch (err) {
      if (uploadSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : "解析导入文件失败");
    } finally {
      if (uploadSeqRef.current === seq) setBusy(null);
    }
  };

  const start = async () => {
    if (!preview || !fileId || busy) return;
    setBusy("starting");
    setError(null);
    try {
      const created = await runImport({
        fileId,
        format,
        columnJson: buildImportColumnJson(config.columns),
        service: config.service,
        addPath: config.addPath,
      });
      setStatus(null);
      setRunId(created.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "发起导入失败");
    } finally {
      setBusy(null);
    }
  };

  const downloadTemplate = async () => {
    if (templating) return;
    setTemplating(true);
    try {
      const name = await downloadImportTemplate(config.columns, "xlsx");
      toast?.success(`已下载「${name}」`, "按模板表头逐列填写后再导入");
    } catch (err) {
      toast?.error("下载导入模板失败", err instanceof Error ? err.message : "请稍后重试");
    } finally {
      setTemplating(false);
    }
  };

  const downloadErrors = async () => {
    if (!runId || downloading) return;
    setDownloading(true);
    try {
      await downloadImportErrors(runId, `导入错误-${config.title}.csv`);
    } catch (err) {
      toast?.error("下载错误明细失败", err instanceof Error ? err.message : "请稍后重试");
    } finally {
      setDownloading(false);
    }
  };

  const totalRows = preview ? countOf(preview.totalRows) : 0;
  const sampleRows = preview?.rows.slice(0, 10) ?? [];
  const running = Boolean(runId) && (!status || status.status === 0);
  const finished = status && status.status !== 0 ? status : null;
  const failedCount = finished ? countOf(finished.failedRows) : 0;
  const labelOf = (target: string) => config.columns.find((column) => column.field === target)?.label ?? target;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`导入${config.title}`}
      description="支持 Excel（.xlsx）与 CSV（.csv）：按模板表头填写，先校验预览，确认后写入。"
      size="lg"
      bodyClassName="space-y-3"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="xs" icon={<FileSpreadsheet size={13} />} loading={templating} onClick={() => void downloadTemplate()}>
            下载导入模板
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            {finished && failedCount > 0 ? (
              <Button variant="secondary" size="sm" icon={<Download size={13} />} loading={downloading} onClick={() => void downloadErrors()}>
                下载错误明细
              </Button>
            ) : null}
            {finished ? (
              <Button variant="secondary" size="sm" onClick={reset}>
                再导一份
              </Button>
            ) : null}
            {!runId ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Upload size={13} />}
                  disabled={busy === "preparing"}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {file ? "重新选择文件" : "选择文件"}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  loading={busy === "starting"}
                  disabled={!preview || totalRows === 0 || busy === "preparing"}
                  onClick={() => void start()}
                >
                  开始导入
                </Button>
              </>
            ) : null}
            <Button variant="secondary" size="sm" onClick={onClose}>
              {running ? "后台运行" : "关闭"}
            </Button>
          </div>
        </div>
      }
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".xlsx,.csv"
        className="hidden"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = "";
          if (picked) void pickFile(picked);
        }}
      />

      {error ? (
        <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[12.5px] text-danger">
          <CircleAlert size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      ) : null}

      {!file && !runId ? (
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            const dropped = event.dataTransfer.files?.[0];
            if (dropped) void pickFile(dropped);
          }}
        >
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={cn(
              "flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed px-4 py-8 text-center transition-colors",
              dragOver ? "border-accent bg-accent-soft/50" : "border-line-strong bg-sunken/40 hover:border-accent hover:bg-accent-soft/40",
            )}
          >
            <Upload size={22} className="text-muted" />
            <span className="text-[13px] text-ink">点击选择文件，或把文件拖到这里</span>
            <span className="text-[12px] text-muted">支持 .xlsx / .csv，单个文件不超过 32MB；不确定格式先下载导入模板</span>
          </button>
        </div>
      ) : null}

      {file ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <FileSpreadsheet size={16} className="shrink-0 text-accent" />
            <div className="min-w-0">
              <div className="truncate text-[13px] text-ink" title={file.name}>
                {file.name}
              </div>
              <div className="text-[12px] text-muted">
                {busy === "preparing"
                  ? "正在上传并校验…"
                  : preview
                    ? `校验通过，共 ${totalRows} 行待导入`
                    : error
                      ? "文件未通过校验"
                      : "已选择"}
              </div>
            </div>
          </div>
          {busy === "preparing" ? <Loader2 size={16} className="animate-spin text-muted" /> : null}
        </div>
      ) : null}

      {preview && !runId ? (
        <>
          {preview.messages.length > 0 ? (
            <ul className="space-y-1 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
              {preview.messages.slice(0, 6).map((message, index) => (
                <li key={index} className="flex items-start gap-1.5">
                  <CircleAlert size={13} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 break-words">{message}</span>
                </li>
              ))}
              {preview.messages.length > 6 ? (
                <li className="pl-4 text-[12px]">…另有 {preview.messages.length - 6} 条提示</li>
              ) : null}
            </ul>
          ) : null}
          <div className="overflow-auto rounded-lg border border-line">
            <table className="w-full min-w-max border-separate border-spacing-0 text-[12.5px]">
              <thead>
                <tr className="bg-sunken text-left text-ink-soft">
                  {preview.columns.map((column, index) => (
                    <th key={`${column}-${index}`} className="whitespace-nowrap border-b border-line px-2.5 py-1.5 font-medium">
                      {labelOf(column)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sampleRows.length === 0 ? (
                  <tr>
                    <td colSpan={Math.max(preview.columns.length, 1)} className="px-2.5 py-5 text-center text-muted">
                      文件里没有数据行
                    </td>
                  </tr>
                ) : (
                  sampleRows.map((row, rowIndex) => (
                    <tr key={rowIndex} className="border-b border-line last:border-b-0">
                      {preview.columns.map((_, cellIndex) => {
                        const cell = row[cellIndex] ?? "";
                        return (
                          <td key={cellIndex} className="max-w-[240px] truncate whitespace-nowrap px-2.5 py-1.5 text-ink" title={cell}>
                            {cell === "" ? <span className="text-muted">—</span> : cell}
                          </td>
                        );
                      })}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <p className="text-[12px] text-muted">
            {totalRows > sampleRows.length ? `以上为前 ${sampleRows.length} 行样例，` : ""}
            确认无误后点击「开始导入」，校验通过的行会逐行写入。
          </p>
        </>
      ) : null}

      {runId ? (
        <div className="space-y-2 rounded-lg border border-line bg-sunken/40 px-3 py-3 text-[13px]">
          {running ? (
            <div className="flex items-center gap-2 text-ink">
              <Loader2 size={15} className="animate-spin text-accent" />
              <span>正在导入，请稍候…（关掉弹窗也会在后台继续）</span>
            </div>
          ) : finished?.status === 1 ? (
            <div className="flex items-center gap-2 text-success">
              <CheckCircle2 size={15} />
              <span>导入完成：成功 {countOf(finished.successRows)} 行</span>
            </div>
          ) : finished?.status === 2 ? (
            <div className="flex items-center gap-2 text-warn">
              <CircleAlert size={15} />
              <span>
                部分成功：成功 {countOf(finished.successRows)} 行，失败 {countOf(finished.failedRows)} 行
              </span>
            </div>
          ) : (
            <div className="flex items-start gap-2 text-danger">
              <CircleAlert size={15} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">导入失败：{finished?.errorMsg || "请核对文件内容后重试"}</span>
            </div>
          )}
          {status ? (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted">
              <span>
                总行数 <b className="tnum text-ink">{countOf(status.totalRows)}</b>
              </span>
              <span>
                成功 <b className="tnum text-success">{countOf(status.successRows)}</b>
              </span>
              <span>
                失败 <b className="tnum text-danger">{countOf(status.failedRows)}</b>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}