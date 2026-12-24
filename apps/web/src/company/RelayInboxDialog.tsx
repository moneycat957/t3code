// oxlint-disable t3code/no-untranslated-copy -- Only this fork's users see these texts, so they are plain Chinese.
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { ensureLocalApi } from "../localApi";
import { buildThreadRouteParams } from "../threadRoutes";
import { RelayProgress } from "./RelayProgress";
import {
  formatRelaySize,
  refreshRelayStatus,
  relayRequest,
  runRelayJob,
  type RelayInbox,
  type RelayJob,
  type RestoreResult,
} from "./relayApi";
import { useRelayStore } from "./relayStore";

type Package = RelayInbox["packages"][number];

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const formatTime = (time: string | number) => timeFormat.format(new Date(time));

const close = () => useRelayStore.setState({ inboxOpen: false });

export function RelayInboxDialog() {
  const navigate = useNavigate();
  const [inbox, setInbox] = useState<RelayInbox | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<{ readonly id: string; readonly job: RelayJob } | null>(
    null,
  );

  const load = () =>
    relayRequest<RelayInbox>("/inbox").then(
      (result) => {
        setInbox(result);
        setError(null);
      },
      (cause: unknown) => setError(errorText(cause)),
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the inbox once per opening
  useEffect(() => {
    void load();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per opening
  }, []);

  const restore = async (entry: Package) => {
    setError(null);
    setActive({
      id: entry.id,
      job: { state: "running", step: "正在准备", progress: null, error: null, result: null },
    });
    try {
      const finished = await runRelayJob("/restore", { packageId: entry.id }, (job) =>
        setActive({ id: entry.id, job }),
      );
      if (finished.state === "failed") throw new Error(finished.error ?? "恢复失败");
      const { threads, folders } = finished.result as RestoreResult;
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `已恢复 ${threads.length} 个对话`,
          description: `项目文件在 ${folders.join("、")}`,
        }),
      );
      const first = threads[0];
      if (first !== undefined && useRelayStore.getState().inboxOpen) {
        close();
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(first) });
      }
    } catch (cause) {
      setError(errorText(cause));
      toastManager.add(
        stackedThreadToast({ type: "error", title: "恢复失败", description: errorText(cause) }),
      );
    }
    setActive(null);
    void load();
    void refreshRelayStatus();
  };

  const remove = async (entry: Package) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      `删除${entry.sender}发来的这个接力？\n删除后不能再从服务器恢复，已经恢复的对话不受影响。`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await relayRequest("/delete", { packageId: entry.id }).catch((cause: unknown) =>
      setError(errorText(cause)),
    );
    void load();
    void refreshRelayStatus();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>对话接力</DialogTitle>
          <DialogDescription>
            同事发来的对话。恢复后会新建一个项目文件夹，不会动你现有的文件。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error === null ? null : (
            <p role="alert" className="mb-3 text-destructive text-sm">
              {error}
            </p>
          )}
          {inbox === null ? (
            error === null ? (
              <p className="flex items-center gap-2 text-muted-foreground text-sm">
                <Spinner size="sm" />
                正在读取…
              </p>
            ) : null
          ) : inbox.packages.length === 0 ? (
            <p className="text-muted-foreground text-sm">现在没有同事发来的接力。</p>
          ) : (
            <ul className="flex flex-col divide-y">
              {inbox.packages.map((entry) => (
                <li key={entry.id} className="flex flex-col gap-2 py-3 text-sm first:pt-0">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium wrap-anywhere">
                        {entry.header === null
                          ? "（本机的密钥换过，打不开这个接力，请让对方重新发送）"
                          : entry.header.threads.map((thread) => thread.title).join("、")}
                      </div>
                      <div className="text-muted-foreground text-xs">
                        {entry.sender}
                        {entry.senderDevice ? `（${entry.senderDevice}）` : ""} ·{" "}
                        {formatTime(entry.createdAt)} · {formatRelaySize(entry.sizeBytes)} ·{" "}
                        {formatTime(entry.expiresAt * 1000)} 到期
                      </div>
                      {entry.header?.folders.map((folder, index) => (
                        // oxlint-disable-next-line react/no-array-index-key -- a fixed list
                        <div key={index} className="text-muted-foreground text-xs">
                          {folder.title}：
                          {folder.missing === null
                            ? `带了 ${folder.fileCount} 个项目文件`
                            : `没有带项目文件（${folder.missing}）`}
                        </div>
                      ))}
                      {entry.header?.note ? (
                        <p className="mt-1 whitespace-pre-wrap wrap-anywhere">
                          留言：{entry.header.note}
                        </p>
                      ) : null}
                      {entry.restoredAt === null ? null : (
                        <div className="text-muted-foreground text-xs">
                          {formatTime(entry.restoredAt)} 恢复过
                        </div>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant={entry.restoredAt === null ? "default" : "outline"}
                      disabled={active !== null || entry.header === null}
                      onClick={() => void restore(entry)}
                    >
                      {entry.restoredAt === null ? "恢复" : "再恢复一份"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={active !== null}
                      onClick={() => void remove(entry)}
                    >
                      删除
                    </Button>
                  </div>
                  {active?.id === entry.id ? <RelayProgress job={active.job} /> : null}
                </li>
              ))}
            </ul>
          )}
          {inbox === null ? null : (
            <p className="mt-4 text-muted-foreground text-xs">
              本机接力指纹 {inbox.fingerprint}（和管理后台里这台电脑显示的一致才对）
            </p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
