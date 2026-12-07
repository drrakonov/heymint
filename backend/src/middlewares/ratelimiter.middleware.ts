import { rateLimit } from "express-rate-limit";

const limiter = rateLimit({
	windowMs: 15 * 60 * 1000,
	limit: 100,
	standardHeaders: "draft-8",
	legacyHeaders: false,
	ipv6Subnet: 56,
});

export const otpSendLimiter = rateLimit({
	windowMs: 15 * 60 * 1000,
	limit: 10,
	standardHeaders: "draft-8",
	legacyHeaders: false,
	ipv6Subnet: 56,
	message: {
		success: false,
		message: "Too many verification code requests. Please wait a few minutes and try again.",
	},
});

export const otpSignupLimiter = rateLimit({
	windowMs: 15 * 60 * 1000,
	limit: 15,
	standardHeaders: "draft-8",
	legacyHeaders: false,
	ipv6Subnet: 56,
	message: {
		success: false,
		message: "Too many signup attempts. Please wait a few minutes and try again.",
	},
});

export default limiter;
