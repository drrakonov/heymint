import { useAvatarStore } from "@/store/avatarStore";
import { Avatar, AvatarFallback, AvatarImage } from "../ui/avatar";
import { useNavigate } from "react-router-dom";
import { avatarList } from "@/lib/constants"


const ProfileLogo = () => {
  const navigate = useNavigate();
  const { activeAvatarIndex } = useAvatarStore();
  const avatarSrc = avatarList[activeAvatarIndex];

  return (
    <button
      className="surface-control rounded-full p-1 transition-colors focus-visible:outline-2 focus-visible:outline-white/35"
      onClick={() => navigate("/dashboard/profile")}
      aria-label="View Profile"
      type="button"
    >
      <Avatar className="bg-cardbg">
        <AvatarImage src={avatarSrc} />
        <AvatarFallback>CN</AvatarFallback>
      </Avatar>
    </button>
  );
};

export default ProfileLogo;
