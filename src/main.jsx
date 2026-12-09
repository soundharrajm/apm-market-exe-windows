import React from 'react'
import ReactDOM from 'react-dom/client'
import { ChakraProvider } from '@chakra-ui/react'
import theme from './theme.js'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import AppCrashScreen from './components/AppCrashScreen.jsx'

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ChakraProvider theme={theme}>
      <ErrorBoundary name="App" fallback={({ error, reset }) => <AppCrashScreen error={error} onRetry={reset} />}>
        <App />
      </ErrorBoundary>
    </ChakraProvider>
  </React.StrictMode>
)
