import { Provider } from 'react-redux';
import { PersistGate } from 'redux-persist/integration/react';
import AppSkeleton from '@components/AppSkeleton';
import { store, persistor } from './index';

export function ReduxProvider({ children }: { children: React.ReactNode }) {
  return (
    <Provider store={store}>
      {/* The app (and with it session revival) still starts only once the saved
          state is read; until then a static skeleton, also in the server HTML. */}
      <PersistGate loading={<AppSkeleton />} persistor={persistor}>
        {children}
      </PersistGate>
    </Provider>
  );
}
