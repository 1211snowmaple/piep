import { useEffect, useRef, useState } from "react";
import { notifications } from "@mantine/notifications";
import { errorMessage } from "@/lib/format";
import { getUpdateJobCommand } from "@/services/updateJobApi";
import type { UpdateJobLog, UpdateJobSnapshot, useUpdateJobs } from "@/features/updates/updateJobs";

interface JobLogs { logs: UpdateJobLog[]; cursor: number | null }

function merged(current: UpdateJobLog[], incoming: UpdateJobLog[]): UpdateJobLog[] {
  return [...new Map([...current, ...incoming].map((log) => [log.id, log])).values()].sort((a, b) => a.id - b.id);
}

/**
 * 保存・確認のジョブの記録。開いた一つだけを読み、動いている間は届いた分を足していく。
 */
export function useUpdateJobLogs(updateJobs: ReturnType<typeof useUpdateJobs>) {
  const [openJob, setOpenJob] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [cache, setCache] = useState<Record<string, JobLogs>>({});
  const request = useRef(0);
  const { activeSnapshot, selectJob } = updateJobs;

  const add = (snapshot: UpdateJobSnapshot, older: boolean) => setCache((current) => {
    const known = current[snapshot.jobId];
    return {
      ...current,
      [snapshot.jobId]: {
        logs: merged(known?.logs ?? [], snapshot.logs),
        // 前へさかのぼった位置を、進行の知らせで先頭へ戻さない。
        cursor: older || !known ? snapshot.previousLogCursor : known.cursor,
      },
    };
  });

  useEffect(() => { if (activeSnapshot) add(activeSnapshot, false); }, [activeSnapshot]);

  const read = async (load: () => Promise<UpdateJobSnapshot | null | undefined>, older: boolean) => {
    const id = ++request.current;
    setLoading(true);
    try {
      const snapshot = await load();
      if (snapshot) add(snapshot, older);
    } catch (error) {
      if (id === request.current) notifications.show({ color: "red", title: "処理の記録を読み込めません", message: errorMessage(error) });
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  return {
    openJob,
    loading,
    logs: (jobId: string) => cache[jobId]?.logs ?? [],
    cursor: (jobId: string) => cache[jobId]?.cursor ?? null,
    toggle: (jobId: string) => {
      if (openJob === jobId) { setOpenJob(null); return; }
      setOpenJob(jobId);
      void read(() => selectJob(jobId), false);
    },
    loadOlder: (jobId: string) => {
      const cursor = cache[jobId]?.cursor;
      if (cursor) void read(() => getUpdateJobCommand(jobId, null, cursor), true);
    },
  };
}
