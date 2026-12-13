"""
Pytest configuration and fixtures for testing.
"""
import pytest
from datetime import datetime
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, Session
from fastapi.testclient import TestClient

from app.main import app
from app.models.base import Base
from app.models.user import User
from app.models.subscription_tier import SubscriptionTier
from app.models.user_token_usage import UserTokenUsage
from app.models.signup_event import SignupEvent  # noqa: F401 — register with Base.metadata
from app.db import get_db


# Use SQLite in-memory database for tests
SQLALCHEMY_DATABASE_URL = "sqlite:///./test.db"

engine = create_engine(
    SQLALCHEMY_DATABASE_URL,
    connect_args={"check_same_thread": False}
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(scope="function")
def db():
    """Create a fresh database for each test."""
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    # Seed subscription tiers
    free_tier = SubscriptionTier(
        id=1,
        name="free",
        display_name="Free",
        daily_token_limit=5000,
        monthly_token_limit=150000,
        daily_audio_generation_limit=5,
        monthly_audio_generation_limit=50,
        created_at=datetime.utcnow(),
        updated_at=datetime.utcnow()
    )
    paid_tier = SubscriptionTier(
        id=2,
        name="paid",
        display_name="Paid",
        daily_token_limit=20000,
        monthly_token_limit=600000,
        daily_audio_generation_limit=20,
        monthly_audio_generation_limit=200,
        created_at=datetime.utcnow(),
        updated_at=datetime.utcnow()
    )
    db.add(free_tier)
    db.add(paid_tier)
    db.commit()

    try:
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(scope="function")
def client(db):
    """Create a test client with database override."""
    def override_get_db():
        try:
            yield db
        finally:
            pass

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


@pytest.fixture
def mock_clerk_token():
    """Mock Clerk JWT token for testing."""
    # In real tests, you'd generate a valid JWT or use a mock
    return "mock_clerk_token_12345"


@pytest.fixture
def test_user(db):
    """Create a test user."""
    user = User(
        clerk_user_id="test_clerk_user_123",
        email="test@example.com",
        plan="free",
        status="active"
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def paid_test_user(db):
    """Create a test user with paid plan."""
    user = User(
        clerk_user_id="paid_clerk_user_456",
        email="paid@example.com",
        plan="paid",
        status="active"
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture(autouse=True)
def _reset_user_returning_debounce():
    """Clear the /v1/me user_returning GA4 debounce between tests.

    The debounce cache is module-level in-process state; without this reset a
    test that fires user_returning for a clerk id would suppress the event in
    every later test reusing the same fixture user.
    """
    from app.routes import me

    me._returning_last_fired.clear()
    yield
    me._returning_last_fired.clear()
