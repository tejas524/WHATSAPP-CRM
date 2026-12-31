"use client";

import { useState } from "react";
import { Eraser } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { useCan } from "@/hooks/use-can";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

export function ClearAiMemoryButton({ conversationId }: { conversationId: string }) {
  const t = useTranslations("Inbox.aiMemory");
  const canSend = useCan("send-messages");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!canSend) return null;

  async function clearMemory() {
    setBusy(true);
    try {
      const response = await fetch(`/api/ai/memory/${conversationId}`, { method: "DELETE" });
      if (!response.ok) {
        toast.error(t("error"));
        return;
      }
      setOpen(false);
      toast.success(t("success"));
    } catch {
      toast.error(t("error"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
      <AlertDialogTrigger
        render={<Button variant="ghost" size="icon-sm" />}
        aria-label={t("action")}
        title={t("action")}
      >
        <Eraser aria-hidden="true" />
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("title")}</AlertDialogTitle>
          <AlertDialogDescription>{t("description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={clearMemory} disabled={busy} aria-busy={busy}>
            {t(busy ? "clearing" : "action")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
