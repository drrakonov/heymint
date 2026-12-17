import { Response, Request, NextFunction } from "express"
import jwt, { JwtPayload } from 'jsonwebtoken'
import { z } from "zod"
import { meetingInputType } from "../utils/Types";


const sendOtpSchema = z.object({
    email: z.string().trim().email("Please enter a valid email address"),
});
const authSignInSchema = z.object({
    email: z.string().trim().email("Please enter a valid email address"),
    password: z.string().min(6, "Password must be at least 6 characters"),
    otp: z.string().trim().regex(/^\d{6}$/, "Please enter the 6-digit verification code")
});
const authLoginSchema = z.object({
    email: z.string().trim().email("Please enter a valid email address"),
    password: z.string().min(6, "Password must be at least 6 characters"),
});

const updateProfile = z.object({
    newName: z.string({ error: "Username is required" })
        .trim()
        .refine((val) => !/[\u0000-\u001F\u007F]/.test(val), "Username contains invalid characters")
        .transform((val) => val.replace(/ {2,}/g, " "))
        .pipe(
            z.string()
                .min(3, "Username must be at least 3 characters")
                .max(20, "Username must be 20 characters or less")
        ),
});

const validateBody = (schema: z.ZodTypeAny, fallbackMessage = "Validation error") =>
    (req: Request, res: Response, next: NextFunction): any => {
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
            const message = parsed.error.issues[0]?.message || fallbackMessage;
            return res.status(400).json({ success: false, message });
        }
        req.body = parsed.data;
        next();
    };

export const validateMeetingInput = (req: Request, res: Response, next: NextFunction): any => {
    const parsed = meetingInputType.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ success: false, message: "Validation error" });
    }
    next();
};

export const validateSendOtp = validateBody(sendOtpSchema);
export const validateSignupAuth = validateBody(authSignInSchema);
export const validateLoginAuth = validateBody(authLoginSchema);
export const validateUpdateProfile = validateBody(updateProfile);

export const authenticate = (req: Request, res: Response, next: NextFunction): any => {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) {
        return res.status(401).json({ message: "No token" });
    }

    const token = auth.split(" ")[1];
    try {

        const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET!) as JwtPayload
        if (typeof decoded?.userId !== "string" || !decoded.userId) {
            return res.status(401).json({ message: "Invalid token" });
        }
        req.user = { id: decoded.userId };
        next();

    } catch (err) {
        res.status(401).json({ message: "Invalid token" })
    }
}
