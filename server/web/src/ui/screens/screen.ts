/// A screen owns a region of the app. `mount` builds its DOM once; `update`
/// patches only the dynamic nodes (never rebuilds); `unmount` detaches it when
/// the operator navigates away. The store outlives every screen.
export interface Screen {
  mount(root: HTMLElement): void;
  update(): void;
  unmount(): void;
}
