import { useState } from "react";

type PasswordInputProps = {
  required?: boolean;
  autoComplete?: string;
  minLength?: number;
  value: string
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
}

export default function PasswordInput({value, onChange, required, autoComplete, minLength}: PasswordInputProps) {
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className="w-full">
      <div className="relative w-full">
        <input
          id="password"
          aria-label="Password"
          required={required}
          autoComplete={autoComplete}
          minLength={minLength}
          type={showPassword ? "text" : "password"}
          className="surface-input w-full px-4 py-2 pr-11"
          placeholder="Password"
          value={value}
          onChange={onChange}
        />

        <button
          type="button"
          aria-label={showPassword ? "Hide password" : "Show password"}
          aria-pressed={showPassword}
          onClick={() => setShowPassword(!showPassword)}
          className="absolute inset-y-0 end-0 flex items-center z-20 p-3 cursor-pointer text-text-secondary hover:text-text-primary rounded-e-md focus-visible:outline-2 focus-visible:outline-white/35"
        >
          <svg
            className="shrink-0 size-3.5"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {showPassword ? (
              <>
                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"></path>
                <circle cx="12" cy="12" r="3"></circle>
              </>
            ) : (
              <>
                <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"></path>
                <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"></path>
                <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"></path>
                <line x1="2" x2="22" y1="2" y2="22"></line>
              </>
            )}
          </svg>
        </button>
      </div>
    </div>
  );
}
