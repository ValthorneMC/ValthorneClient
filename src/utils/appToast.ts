import { toastStore, type ToastType } from "@/utils/toast";

export type AppToastType = ToastType;

// A new message replaces the previous one, so they never pile up. Progress and
// update notices have their own ids and are left alone.
export function addAppToast(
  message: string,
  type: AppToastType = "info",
  duration = 5000
) {
  toastStore.show({ id: "app-message", title: message, type, duration });
}
