import { MantineProvider } from "@mantine/core";
import { render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TicketEntry } from "./Entry";

afterEach(() => vi.unstubAllGlobals());

it("券を使う途中で完了処理が変わっても、券は一度だけ使って最新の処理を呼ぶ", async () => {
  let finish!: (response: Response) => void;
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/admin/web/ticket-info") return Response.json({ kind: "login", username: null });
    expect(path).toBe("/api/admin/web/ticket");
    return new Promise<Response>((resolve) => { finish = resolve; });
  });
  vi.stubGlobal("fetch", fetch);
  const originalDone = vi.fn();
  const latestDone = vi.fn();
  const onInvalid = vi.fn();
  const entry = (onDone: () => void) => (
    <MantineProvider><TicketEntry ticket="test-ticket" onDone={onDone} onInvalid={onInvalid} /></MantineProvider>
  );
  const page = render(entry(originalDone));
  await waitFor(() => expect(finish).toBeDefined());

  page.rerender(entry(latestDone));
  finish(Response.json({}));

  await waitFor(() => expect(latestDone).toHaveBeenCalledOnce());
  expect(originalDone).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});
