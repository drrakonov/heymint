import { AlertCircle, Check, Info, Loader2, X } from "lucide-react";
import toast, { ToastBar, Toaster, type Toast } from "react-hot-toast";

const toneStyles: Record<Toast["type"], { border: string; badge: string; icon: React.ReactNode }> = {
  success: {
    border: "rgba(81, 220, 176, 0.30)",
    badge: "border-[#51dcb0]/30 bg-[#51dcb0]/15 text-[#51dcb0]",
    icon: <Check size={14} strokeWidth={2.5} />,
  },
  error: {
    border: "rgba(223, 129, 128, 0.35)",
    badge: "border-[#df8180]/30 bg-[#df8180]/15 text-[#df8180]",
    icon: <AlertCircle size={14} strokeWidth={2.2} />,
  },
  loading: {
    border: "rgba(81, 220, 176, 0.22)",
    badge: "border-[#51dcb0]/25 bg-[#51dcb0]/10 text-[#51dcb0]",
    icon: <Loader2 size={14} className="animate-spin" />,
  },
  blank: {
    border: "rgba(161, 165, 164, 0.20)",
    badge: "border-white/15 bg-white/5 text-[#a1a5a4]",
    icon: <Info size={14} />,
  },
  custom: {
    border: "rgba(38, 40, 43, 0.95)",
    badge: "border-white/15 bg-white/5 text-[#a1a5a4]",
    icon: <Info size={14} />,
  },
};

export default function AppToaster() {
  return (
    <Toaster
      position="top-center"
      gutter={10}
      toastOptions={{
        duration: 3200,
        error: { duration: 4500 },
      }}
    >
      {(t) => {
        const tone = toneStyles[t.type] ?? toneStyles.blank;
        return (
          <ToastBar
            toast={t}
            style={{
              background: "#111214",
              color: "#f3f3f3",
              border: `1px solid ${tone.border}`,
              borderRadius: "14px",
              padding: "10px 12px",
              maxWidth: "420px",
              boxShadow: "0 18px 48px rgba(0, 0, 0, 0.45)",
              ...t.style,
            }}
          >
            {({ message }) => (
              <div className="flex w-full items-center gap-3">
                <span
                  aria-hidden="true"
                  className={`grid h-7 w-7 shrink-0 place-items-center rounded-lg border ${tone.badge}`}
                >
                  {tone.icon}
                </span>
                <div className="min-w-0 flex-1 text-[13px] font-medium leading-snug text-[#f3f3f3] [&>div]:!m-0 [&>div]:!justify-start">
                  {message}
                </div>
                {t.type !== "loading" && (
                  <button
                    type="button"
                    onClick={() => toast.dismiss(t.id)}
                    aria-label="Dismiss notification"
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[#a1a5a4] transition hover:bg-white/10 hover:text-[#f3f3f3]"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            )}
          </ToastBar>
        );
      }}
    </Toaster>
  );
}
