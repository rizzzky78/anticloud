"use client";

import React, { createContext, useContext, useState, useEffect, useRef } from "react";
import { getJob } from "@/actions/jobs";
import { present } from "@/lib/api/types";
import { isAppError, unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { useSession } from "@/lib/auth-client";
import { toast } from "sonner";

export interface JobItem {
  id: string;
  type: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  /** Set by the worker: the archive link or the compressed copy. */
  result: { downloadUrl?: string; derivedFileId?: string } | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

interface JobsContextType {
  jobs: JobItem[];
  isDrawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  addJob: (jobId: string) => void;
  clearJobs: () => void;
}

const storageKey = (userId: string) => `anticloud:recent-jobs:${userId}`;

/** Job ids this browser remembers for a user. */
function readJobIds(userId: string | undefined): string[] {
  if (!userId || typeof window === "undefined") return [];
  try {
    const stored = localStorage.getItem(storageKey(userId));
    return stored ? (JSON.parse(stored) as string[]) : [];
  } catch (e) {
    console.error("Failed to load jobs from localStorage", e);
    return [];
  }
}

const JobsContext = createContext<JobsContextType | undefined>(undefined);

export function JobsProvider({ children }: { children: React.ReactNode }) {
  const { data: session } = useSession();
  const userId = session?.user?.id;

  const [jobs, setJobs] = useState<JobItem[]>([]);
  const [isDrawerOpen, setDrawerOpen] = useState(false);
  const [jobIds, setJobIds] = useState<string[]>(() => readJobIds(userId));
  
  // Keep track of job statuses to detect transitions for toast alerts
  const prevStatusesRef = useRef<Record<string, string>>({});

  // 1. Load job IDs from localStorage once the session is known / the user changes
  if (useChanged(userId) && userId) {
    const stored = readJobIds(userId);
    setJobIds(stored);
    if (stored.length === 0) setJobs([]);
  }

  // 2. Save job IDs to localStorage when they change
  const saveJobIds = (ids: string[]) => {
    if (!userId) return;
    try {
      localStorage.setItem(storageKey(userId), JSON.stringify(ids));
    } catch (e) {
      console.error("Failed to save jobs to localStorage", e);
    }
  };

  // 3. Fetch jobs metadata for all tracked job IDs
  const fetchAllJobs = (idsToFetch: string[]) => {
    const fetchedJobs: JobItem[] = [];
    const invalidIds: string[] = [];
    const failedIds = new Set<string>();

    return Promise.all(
      idsToFetch.map(async (id) => {
        try {
          const job = unwrap(await getJob({ jobId: id }));
          fetchedJobs.push(present(job));
        } catch (err) {
          /** Only a job that is gone leaves the list; a failed request is tried again. */
          if (isAppError(err) && (err.code === "NOT_FOUND" || err.code === "FORBIDDEN")) {
            invalidIds.push(id);
          } else {
            console.error(`Failed to fetch job ${id}`, err);
            failedIds.add(id);
          }
        }
      })
    ).then(() => {
      // Filter out invalid job IDs
      if (invalidIds.length > 0) {
        const cleanIds = idsToFetch.filter((id) => !invalidIds.includes(id));
        setJobIds(cleanIds);
        saveJobIds(cleanIds);
      }

      // Check for transitions and trigger toast alerts
      fetchedJobs.forEach((job) => {
        const prevStatus = prevStatusesRef.current[job.id];
        if (prevStatus && prevStatus !== job.status) {
          if (job.status === "COMPLETED") {
            if (job.type === "BULK_ARCHIVE") {
              toast.success("Bulk download archive is ready!", {
                description: "Click below to download your files.",
                action: {
                  label: "Download ZIP",
                  onClick: () => {
                    if (job.result?.downloadUrl) {
                      window.location.href = job.result.downloadUrl;
                    }
                  },
                },
                duration: 10000,
              });
            } else if (job.type === "COMPRESSION") {
              toast.success("Compression complete!", {
                description: "Your compressed derived file is ready.",
                action: {
                  label: "View File",
                  onClick: () => {
                    if (job.result?.derivedFileId) {
                      window.location.href = `/files/${job.result.derivedFileId}`;
                    }
                  },
                },
                duration: 6000,
              });
            }
          } else if (job.status === "DEAD_LETTER") {
            toast.error(`${job.type === "COMPRESSION" ? "Compression" : "Archive"} job failed`, {
              description: job.error || "An error occurred during execution.",
            });
          }
        }
        // Record new status
        prevStatusesRef.current[job.id] = job.status;
      });

      setJobs((prev) =>
        [...fetchedJobs, ...prev.filter((job) => failedIds.has(job.id))].sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        ),
      );
    });
  };

  // Fetch all jobs whenever job IDs list changes
  useEffect(() => {
    if (jobIds.length > 0) {
      void fetchAllJobs(jobIds);
    }
  }, [jobIds]);

  // 4. Polling interval for active jobs. FAILED is active too: the worker retries it
  // after a pause and only DEAD_LETTER is final.
  useEffect(() => {
    const activeJobs = jobs.filter(
      (job) => job.status === "PENDING" || job.status === "RUNNING" || job.status === "FAILED"
    );

    if (activeJobs.length === 0) return;

    const interval = setInterval(() => {
      void fetchAllJobs(jobIds);
    }, 3000);

    return () => clearInterval(interval);
  }, [jobs, jobIds]);

  const addJob = (jobId: string) => {
    if (jobIds.includes(jobId)) return;
    const nextIds = [jobId, ...jobIds].slice(0, 20); // Keep max 20 recent jobs
    setJobIds(nextIds);
    saveJobIds(nextIds);
  };

  const clearJobs = () => {
    setJobIds([]);
    setJobs([]);
    if (userId) {
      localStorage.removeItem(storageKey(userId));
    }
    prevStatusesRef.current = {};
  };

  return (
    <JobsContext.Provider
      value={{
        jobs,
        isDrawerOpen,
        setDrawerOpen,
        addJob,
        clearJobs,
      }}
    >
      {children}
    </JobsContext.Provider>
  );
}

export function useJobs() {
  const context = useContext(JobsContext);
  if (context === undefined) {
    throw new Error("useJobs must be used within a JobsProvider");
  }
  return context;
}
