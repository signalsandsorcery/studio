from app.models.base import Base
from app.models.user import User
from app.models.subscription_tier import SubscriptionTier
from app.models.user_token_usage import UserTokenUsage
# UserAudioUsage was historically MISSING here — User.audio_usage references
# it by name, so any process importing app.models without also importing
# audio_usage_service failed mapper configuration. The API app masked this by
# importing the service in its routes; the arranger worker (first non-API
# process) crash-looped on it.
from app.models.user_audio_usage import UserAudioUsage
from app.models.signup_event import SignupEvent
from app.models.arranger import (
    Arrangement,
    Blob,
    Bundle,
    BundleFile,
    Draft,
    Duel,
    FeedbackEvent,
    Folder,
    Project,
    ProjectSnapshot,
    RenderJob,
    UserArrangerStorage,
    UserArrangerUsage,
)

__all__ = [
    "Base",
    "User",
    "SubscriptionTier",
    "UserTokenUsage",
    "UserAudioUsage",
    "SignupEvent",
    "Folder",
    "Project",
    "ProjectSnapshot",
    "Bundle",
    "Blob",
    "BundleFile",
    "Arrangement",
    "Draft",
    "Duel",
    "RenderJob",
    "FeedbackEvent",
    "UserArrangerStorage",
    "UserArrangerUsage",
]
