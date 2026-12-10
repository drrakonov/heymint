import { ArrowDownLeft, Plus, ChevronRight } from "lucide-react";
import BrandLogo from "../BrandLogo";
import { Link, useLocation } from "react-router-dom";
import ProfileLogo from "../subComponents/ProfileLogo";
import GitHubIcon from "../subComponents/GitHubIcon";
import { GITHUB_REPO_URL } from "@/lib/constants";
const names: Record<string, string> = {
  profile: "My profile",
  meetings: "Meetings",
  help: "Help center",
  addmeeting: "Create a meeting",
  joinmeeting: "Join a meeting",
  "profile-update": "Edit profile",
};

export default function DashNav() {
  const { pathname } = useLocation();

  return (
    <header className="workspace-topbar">
      <Link to="/dashboard" className="shrink-0" aria-label="HeyMint home">
        <BrandLogo className="w-24 sm:w-28" />
      </Link>
      <div className="ml-8 hidden items-center gap-3 text-xs text-text-secondary lg:flex">
        <span>Workspace</span>
        <ChevronRight size={13} />
        <span className="text-white/80">
          {names[pathname.split("/")[2]] || "Overview"}
        </span>
      </div>
      <div className="ml-auto flex items-center gap-2 sm:gap-3">
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="View HeyMint on GitHub"
          title="View on GitHub"
          className="github-hollow-pill"
        >
          <GitHubIcon className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden sm:inline">GitHub</span>
        </a>
        <Link
          to="/dashboard/joinmeeting"
          className="topbar-action surface-control"
          aria-label="Join meeting"
        >
          <ArrowDownLeft size={16} />
          <span className="hidden sm:inline">Join</span>
        </Link>
        <Link
          to="/dashboard/addmeeting"
          className="topbar-action mint-button"
          aria-label="Create meeting"
        >
          <Plus size={16} />
          <span className="hidden sm:inline">New meeting</span>
        </Link>
        <span className="mx-1 hidden h-6 w-px bg-white/10 sm:block" />
        <ProfileLogo />
      </div>
    </header>
  );
}
