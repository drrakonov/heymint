import axios from "axios";
import toast from "react-hot-toast";

export function getApiErrorMessage(error: unknown, fallback: string): string {
  if (!axios.isAxiosError(error)) return fallback;

  if (!error.response) {
    return error.code === "ECONNABORTED"
      ? "Request timed out. Please try again."
      : "Could not reach HeyMint. Check your connection and try again.";
  }

  const serverMessage = error.response.data?.message;
  if (typeof serverMessage === "string" && serverMessage.trim()) {
    return serverMessage.trim();
  }

  if (error.response.status === 429) {
    return "Too many attempts. Please wait a moment and try again.";
  }

  return fallback;
}

export async function copyTextWithFeedback(
  value: string,
  successMessage: string,
  errorMessage: string
) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(successMessage);
  } catch {
    toast.error(errorMessage);
  }
}
