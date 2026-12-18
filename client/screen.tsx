import React, {useEffect, useState} from "react";
import {PageLoading} from "./PageLoading";

function Unavailable() {
  // A tab left open across deploys may request a retired chunk. Let the user
  // choose whether to reload so edits elsewhere survive.
  return <div className="empty" role="alert">
    <p>Couldn’t load this screen.</p>
    <button className="button" onClick={() => location.reload()}>Reload Stoke</button>
  </div>;
}

// Start one import per screen. A state update on resolution avoids React's
// Suspense fallback delay when swapping routes over a fast connection.
export function screen<P extends object>(load: () => Promise<React.ComponentType<P>>, pending: React.ReactNode = <PageLoading/>) {
  let loaded: React.ComponentType<P> | undefined;
  let loading: Promise<React.ComponentType<P>> | undefined;
  const start = () => {
    loading ??= load()
      .then((component) => {
        loaded = component;
        return component;
      })
      .catch((error) => {
        console.error("Could not load screen", error);
        loaded = Unavailable;
        return Unavailable;
      });
    return loading;
  };
  function Screen(props:P) {
    const [Component, set] = useState(() => loaded);
    useEffect(() => {
      if (Component) return;
      let active = true;
      void start().then(component => {
        if (active) set(() => component);
      });
      return () => { active = false; };
    }, [Component]);
    return Component ? <Component {...props}/> : pending;
  }
  Screen.preload = () => start();
  return Screen;
}
