// Configuration for different environments
const config = {
  apiUrl: process.env.REACT_APP_API_URL || 'http://localhost:8000',
  // Internal search details under each answer: never on by default.
  debug: process.env.REACT_APP_CHAT_DEBUG === 'true',
};

export default config;
