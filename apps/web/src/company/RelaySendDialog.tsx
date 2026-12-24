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
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { RelayProgress } from "./RelayProgress";
import {
  formatRelaySize,
  relayRequest,
  runRelayJob,
  type RelayJob,
  type RelayPreview,
} from "./relayApi";
import { useRelayStore } from "./relayStore";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function RelaySendDialog({ threadIds }: { readonly threadIds: ReadonlyArray<ThreadId> }) {
  const [preview, setPreview] = useState<RelayPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [includeFiles, setIncludeFiles] = useState(true);
  const [note, setNote] = useState("");
  const [job, setJob] = useState<{ readonly job: RelayJob; readonly id: string | null } | null>(
    null,
  );
  const noteId = useId();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks this machine's server once per opening what would be sent
  useEffect(() => {
    let current = true;
    relayRequest<RelayPreview>("/preview", { threadIds }).then(
      (result) => current && setPreview(result),
      (cause: unknown) => current && setError(errorText(cause)),
    );
    return () => {
      current = false;
    };
  }, [threadIds]);

  const close = () => {
    // Another opening may already have replaced this one.
    if (useRelayStore.getState().sending === threadIds) useRelayStore.setState({ sending: null });
  };

  // Sending outlasts the dialog: a toast says how it ended.
  const send = async () => {
    setError(null);
    setJob({
      id: null,
      job: { state: "running", step: "正在准备", progress: null, error: null, result: null },
    });
    try {
      const finished = await runRelayJob(
        "/send",
        { threadIds, includeFiles: includeFiles && canIncludeFiles, note },
        (update, id) => setJob({ job: update, id }),
      );
      if (finished.state === "failed") throw new Error(finished.error ?? "发送失败");
      const { receivers } = finished.result as { readonly receivers: ReadonlyArray<string> };
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "接力已发送",
          description: `${receivers.join("、")}可以在自己的 T3 Code 里恢复并接着做。`,
        }),
      );
      close();
    } catch (cause) {
      setJob(null);
      setError(errorText(cause));
      if (useRelayStore.getState().sending !== threadIds) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "接力没有发出去",
            description: errorText(cause),
          }),
        );
      }
    }
  };

  const canIncludeFiles = preview?.folders.some((folder) => folder.missing === null) ?? false;
  const sending = job !== null;
  const skipped = preview?.folders.flatMap((folder) => folder.skipped) ?? [];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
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
            error === null ? (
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
                      {thread.messages} 条消息 · {thread.operations} 条操作记录 ·{" "}
                      {thread.attachments} 个附件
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
                    disabled={sending || !canIncludeFiles}
                    onCheckedChange={(checked) => setIncludeFiles(checked)}
                  />
                  带上项目文件
                </label>
                {preview.folders.map((folder) => (
                  <div
                    key={folder.path}
                    className="pl-6 text-muted-foreground text-xs wrap-anywhere"
                  >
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
                  disabled={sending}
                  placeholder="做到哪一步、接下来要做什么"
                  onChange={(event) => setNote(event.target.value)}
                />
              </div>
              {job === null ? null : <RelayProgress job={job.job} />}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          {job === null ? (
            <Button variant="outline" size="sm" onClick={close}>
              取消
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={job.id === null}
              onClick={() => void relayRequest("/cancel", { jobId: job.id }).catch(() => undefined)}
            >
              停止发送
            </Button>
          )}
          {sending ? (
            <Button size="sm" onClick={close}>
              关掉窗口，后台继续发
            </Button>
          ) : (
            <Button size="sm" disabled={preview === null} onClick={() => void send()}>
              发送
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
