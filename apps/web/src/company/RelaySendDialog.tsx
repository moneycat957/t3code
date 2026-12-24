// oxlint-disable t3code/no-untranslated-copy -- Only this fork's users see these texts, so they are plain Chinese.
import type { ThreadId } from "@t3tools/contracts";
import { useEffect, useId, useState } from "react";

import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Spinner } from "../components/ui/spinner";
import { Textarea } from "../components/ui/textarea";
import { RelayProgress } from "./RelayProgress";
import { formatRelaySize, relayRequest, startRelaySend, type RelayPreview } from "./relayApi";
import { sameThreads, useRelayStore } from "./relayStore";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function RelaySendDialog({ threadIds }: { readonly threadIds: ReadonlyArray<ThreadId> }) {
  const outgoing = useRelayStore((state) => state.outgoing !== null);
  const close = () => {
    // Another opening may already have replaced this one.
    if (useRelayStore.getState().sending === threadIds) useRelayStore.setState({ sending: null });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        {outgoing ? (
          <RelayOutgoing threadIds={threadIds} close={close} />
        ) : (
          <RelaySendForm threadIds={threadIds} close={close} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

interface RelaySendPartProps {
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly close: () => void;
}

function RelayOutgoing({ threadIds, close }: RelaySendPartProps) {
  const outgoing = useRelayStore((state) => state.outgoing);
  if (outgoing === null) return null;
  return (
    <>
      <DialogHeader>
        <DialogTitle>正在发送对话接力</DialogTitle>
        <DialogDescription>
          {sameThreads(outgoing.threadIds, threadIds)
            ? "关掉窗口也会继续发，进度在侧边栏左下方，点一下能再打开这里。退出 T3 Code 会中断发送。"
            : "上一个接力还在发送，等它发完或停止后，才能发这一个。"}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <RelayProgress job={outgoing} />
      </DialogPanel>
      <DialogFooter>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void relayRequest("/cancel", { jobId: outgoing.jobId }).catch(() => undefined)
          }
        >
          停止发送
        </Button>
        <Button size="sm" onClick={close}>
          关掉窗口，后台继续发
        </Button>
      </DialogFooter>
    </>
  );
}

function RelaySendForm({ threadIds, close }: RelaySendPartProps) {
  const [retry] = useState(() => {
    const { failed } = useRelayStore.getState();
    return sameThreads(failed?.threadIds, threadIds) ? failed : null;
  });
  const [preview, setPreview] = useState<RelayPreview | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [error, setError] = useState<string | null>(retry?.message ?? null);
  const [includeFiles, setIncludeFiles] = useState(retry?.includeFiles ?? true);
  const [note, setNote] = useState(retry?.note ?? "");
  const [starting, setStarting] = useState(false);
  const noteId = useId();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks this machine's server once per opening what would be sent
  useEffect(() => {
    let current = true;
    relayRequest<RelayPreview>("/preview", { threadIds }).then(
      (result) => current && setPreview(result),
      (cause: unknown) => {
        if (!current) return;
        setPreviewFailed(true);
        setError(errorText(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [threadIds]);

  const send = () => {
    setError(null);
    setStarting(true);
    startRelaySend({ threadIds, includeFiles: includeFiles && canIncludeFiles, note }).catch(
      (cause: unknown) => {
        setStarting(false);
        setError(errorText(cause));
      },
    );
  };

  const canIncludeFiles = preview?.folders.some((folder) => folder.missing === null) ?? false;
  const skipped = preview?.folders.flatMap((folder) => folder.skipped) ?? [];

  return (
    <>
      <DialogHeader>
        <DialogTitle>发送对话接力</DialogTitle>
        <DialogDescription>
          把对话的全部内容、附件、AI 执行过的操作和项目文件加密后发出去，对方恢复后可以接着做。
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {error !== null ? (
          <p role="alert" className="mb-3 text-destructive text-sm">
            {error}
          </p>
        ) : null}
        {preview === null ? (
          !previewFailed ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              正在查看要带上哪些内容…
            </p>
          ) : null
        ) : (
          <div className="flex flex-col gap-4 text-sm">
            <p>
              发给：
              <span className="font-medium">
                {preview.receivers
                  .map(({ name, deviceName }) => (deviceName ? `${name}（${deviceName}）` : name))
                  .join("、")}
              </span>
            </p>
            <ul className="flex flex-col gap-2">
              {preview.threads.map((thread, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- a fixed list read once
                <li key={index} className="min-w-0">
                  <div className="truncate font-medium">{thread.title}</div>
                  <div className="text-muted-foreground text-xs">
                    {thread.messages} 条消息 · {thread.operations} 条操作记录 · {thread.attachments}{" "}
                    个附件
                  </div>
                  {thread.running ? (
                    <div className="text-warning-foreground text-xs">
                      AI 还在运行，只会带上目前为止的内容
                    </div>
                  ) : null}
                  {thread.notes.map((text) => (
                    <div key={text} className="text-warning-foreground text-xs">
                      {text}
                    </div>
                  ))}
                </li>
              ))}
            </ul>
            <div className="flex flex-col gap-1.5">
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={includeFiles && canIncludeFiles}
                  disabled={starting || !canIncludeFiles}
                  onCheckedChange={(checked) => setIncludeFiles(checked)}
                />
                带上项目文件
              </label>
              {preview.folders.map((folder) => (
                <div key={folder.path} className="pl-6 text-muted-foreground text-xs wrap-anywhere">
                  {folder.path}：
                  {folder.missing === null
                    ? `${folder.files} 个文件，${formatRelaySize(folder.bytes)}`
                    : `不能带上（${folder.missing}）`}
                </div>
              ))}
              {includeFiles && skipped.length > 0 ? (
                <details className="pl-6 text-muted-foreground text-xs">
                  <summary className="cursor-pointer">有 {skipped.length} 个文件不会带上</summary>
                  <ul className="mt-1 max-h-32 overflow-y-auto wrap-anywhere">
                    {skipped.map((file) => (
                      <li key={file.path}>
                        {file.path}：{file.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={noteId}>留言（可不填）</label>
              <Textarea
                id={noteId}
                size="sm"
                value={note}
                maxLength={2000}
                disabled={starting}
                placeholder="做到哪一步、接下来要做什么"
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={close}>
          取消
        </Button>
        <Button size="sm" disabled={preview === null || starting} onClick={send}>
          发送
        </Button>
      </DialogFooter>
    </>
  );
}
