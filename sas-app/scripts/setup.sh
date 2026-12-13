#!/bin/bash

echo "🚀 Setting up the Signals & Sorcery development environment..."

# Check Node.js version
NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 18 ]; then
    echo "❌ Node.js 18+ is required. Current version: $(node -v)"
    exit 1
fi

# Check Python version
PYTHON_VERSION=$(python3 --version | cut -d' ' -f2 | cut -d'.' -f1-2)
PYTHON_MAJOR=$(echo $PYTHON_VERSION | cut -d'.' -f1)
PYTHON_MINOR=$(echo $PYTHON_VERSION | cut -d'.' -f2)

if [ "$PYTHON_MAJOR" -lt 3 ] || ([ "$PYTHON_MAJOR" -eq 3 ] && [ "$PYTHON_MINOR" -lt 9 ]); then
    echo "❌ Python 3.9+ is required. Current version: $PYTHON_VERSION"
    exit 1
fi

echo "✅ Prerequisites check passed"

# Install dependencies
echo "📦 Installing npm dependencies..."
npm install

# Copy environment files if they don't exist
if [ ! -f .env.development ] && [ -f .env.development.example ]; then
    echo "📝 Creating .env.development from template..."
    cp .env.development.example .env.development
fi
if [ ! -f .env ]; then
    echo "📝 Creating .env file from template..."
    cp .env.example .env
    echo "⚠️  Please edit .env with your configuration:"
    echo "   - VITE_SAS_API_URL"
    echo "   - VITE_OAUTH_CLIENT_ID"
fi

# Create required directories
mkdir -p assets build

echo ""
echo "✨ Setup complete! Next steps:"
echo "1. Edit .env with your configuration"
echo "2. Ensure SAS API is running"
echo "3. Run 'npm run electron:dev' to start development"