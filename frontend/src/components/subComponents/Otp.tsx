import { useAuth } from "@/context/AuthContext";
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from "../ui/input-otp";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { AuthBotton } from "./AuthButton";
import { useNavigate } from "react-router-dom";
import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import api from "@/lib/axios";
import { getApiErrorMessage } from "@/lib/feedback";
import axios from "axios";

interface OtpProps {
    email: string;
    password: string;
    expiresInSeconds?: number;
    resendCooldownSeconds?: number;
    redirectTo?: string;
    onBack?: () => void;
}

const formatCountdown = (seconds: number) => {
    const safe = Math.max(0, seconds);
    const minutes = Math.floor(safe / 60);
    const remSeconds = safe % 60;
    return `${minutes}:${remSeconds.toString().padStart(2, "0")}`;
};

const Otp = ({
    email,
    password,
    expiresInSeconds = 180,
    resendCooldownSeconds = 30,
    redirectTo = "/dashboard",
    onBack,
}: OtpProps) => {
    const { signup } = useAuth();
    const navigate = useNavigate();
    const [otp, setOtp] = useState("");
    const [expiresAt, setExpiresAt] = useState(() => Date.now() + expiresInSeconds * 1000);
    const [resendAvailableAt, setResendAvailableAt] = useState(() => Date.now() + resendCooldownSeconds * 1000);
    const [now, setNow] = useState(() => Date.now());
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isResending, setIsResending] = useState(false);

    useEffect(() => {
        const interval = setInterval(() => {
            setNow(Date.now());
        }, 500);
        return () => clearInterval(interval);
    }, []);

    const expiryLeft = Math.max(0, Math.ceil((expiresAt - now) / 1000));
    const resendLeft = Math.max(0, Math.ceil((resendAvailableAt - now) / 1000));
    const expired = expiryLeft === 0;

    const handleOtpVerification = async (event?: React.FormEvent) => {
        event?.preventDefault();
        if (expired) {
            toast.error("That code has expired. Request a new one.");
            return;
        }
        if (otp.length !== 6 || isSubmitting) {
            if (otp.length !== 6) toast.error("Enter the 6-digit verification code.");
            return;
        }
        setIsSubmitting(true);
        try {
            const success = await signup(email, password, otp);
            if (success) navigate(redirectTo, { replace: true });
        } catch (err) {
            console.error("Failed to signup", err);
        } finally {
            setIsSubmitting(false);
        }
    };

    const resendOtp = async () => {
        if (isResending || resendLeft > 0) return;
        if (!email || !password) {
            toast.error("Please enter your email and password again.");
            if (onBack) onBack();
            else navigate("/auth/signup");
            return;
        }

        setIsResending(true);
        try {
            const res = await api.post("/api/auth/send-otp", { email });
            if (res.data.success) {
                const nextExpiry = typeof res.data.expiresInSeconds === "number" ? res.data.expiresInSeconds : expiresInSeconds;
                const nextCooldown = typeof res.data.resendCooldownSeconds === "number" ? res.data.resendCooldownSeconds : resendCooldownSeconds;
                const current = Date.now();
                setNow(current);
                setExpiresAt(current + nextExpiry * 1000);
                setResendAvailableAt(current + nextCooldown * 1000);
                setOtp("");
                toast.success("New verification code sent.");
            } else {
                toast.error(res.data?.message || "Could not resend code. Please try again.");
            }
        } catch (error: unknown) {
            const retryAfter = axios.isAxiosError(error) ? error.response?.data?.retryAfterSeconds : undefined;
            if (typeof retryAfter === "number" && retryAfter > 0) {
                const current = Date.now();
                setNow(current);
                setResendAvailableAt(current + retryAfter * 1000);
            }
            toast.error(getApiErrorMessage(error, "Could not resend code. Please try again."));
            console.error("Failed to resend OTP", error);
        } finally {
            setIsResending(false);
        }
    };

    return (
        <form onSubmit={handleOtpVerification} className="matte-panel flex w-full flex-col items-center justify-center rounded-[28px] p-6 text-center sm:p-8">
            <span className="eyebrow">One last step</span>
            <h1 className="mt-3 text-2xl font-semibold tracking-tight">Verify your email</h1>
            <p className="mb-6 mt-2 break-all text-sm text-text-secondary">
                We sent a six-digit code to <span className="text-white/85">{email}</span>.
            </p>

            <InputOTP maxLength={6} pattern={REGEXP_ONLY_DIGITS} value={otp} onChange={setOtp} autoFocus>
                <InputOTPGroup>
                    <InputOTPSlot index={0} />
                    <InputOTPSlot index={1} />
                    <InputOTPSlot index={2} />
                </InputOTPGroup>
                <InputOTPSeparator />
                <InputOTPGroup>
                    <InputOTPSlot index={3} />
                    <InputOTPSlot index={4} />
                    <InputOTPSlot index={5} />
                </InputOTPGroup>
            </InputOTP>

            {!expired ? (
                <p className="pt-3 text-xs text-text-secondary">
                    Code expires in <span className="font-semibold tabular-nums">{formatCountdown(expiryLeft)}</span>
                </p>
            ) : (
                <p className="pt-3 text-xs text-danger">
                    Code expired. Request a new code below.
                </p>
            )}

            <div className="mt-3 flex items-center gap-3 text-xs text-text-secondary">
                {resendLeft > 0 ? (
                    <span className="tabular-nums">Resend code in {resendLeft}s</span>
                ) : (
                    <button
                        type="button"
                        onClick={resendOtp}
                        disabled={isResending}
                        className="font-medium text-primary hover:underline disabled:opacity-50"
                    >
                        {isResending ? "Sending…" : "Send another code"}
                    </button>
                )}
                {onBack && (
                    <>
                        <span aria-hidden="true">·</span>
                        <button
                            type="button"
                            onClick={onBack}
                            className="font-medium text-text-secondary hover:text-white hover:underline"
                        >
                            Change email
                        </button>
                    </>
                )}
            </div>

            <div className="w-full pt-5">
                <AuthBotton
                    type="submit"
                    disabled={otp.length !== 6 || expired || isSubmitting}
                    label={isSubmitting ? "Verifying…" : "Verify and continue"}
                />
            </div>
        </form>
    );
};

export default Otp;
