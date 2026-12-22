/**
 * The genetic map in three dimensions. Frames are drawn only when something changes:
 * the camera, the size, the data or the highlighted dog.
 */
import { useEffect, useId, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { fitPoints, mapSummary, pickNearest } from "@breed-club/shared/genetics";
import { BUTTON, MARKS, MOUSE_REACH, RING_COLOR, TOUCH_REACH } from "./mapStyle";
import type { MapPoint } from "./useGenetics";

export interface MapViewProps {
  points: MapPoint[];
  onHover(point: MapPoint | null): void;
  /** The dog to ring. */
  highlightId?: string;
}

/** Sizes in the units of the map, which runs from -1 to 1. */
const RADIUS = { other: 0.032, mine: 0.055, focus: 0.12 };
/** The white edge that keeps overlapping dots apart to the eye. */
const EDGE = 0.007;
const CAMERA_DISTANCE = 5.6;
const FIELD_OF_VIEW = 35;
/** Radians an arrow key turns the map, and how much + or - zooms. */
const TURN = Math.PI / 24;
const ZOOM = 1.15;

/** One color for a whole shape, held in its corners so that shapes can be joined. */
function paint(geometry: THREE.BufferGeometry, color: string) {
  const { r, g, b } = new THREE.Color(color);
  const corners = geometry.getAttribute("position").count;
  const colors = Array.from({ length: corners }, () => [r, g, b]).flat();
  return geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
}

/** A dot with its white edge. Four segments make a diamond. */
function dot(kind: MapPoint["kind"], segments: number, edge = EDGE) {
  const radius = RADIUS[kind];
  const parts = [
    paint(new THREE.CircleGeometry(radius, segments), MARKS[kind].color),
    paint(new THREE.RingGeometry(radius, radius + edge, segments), "#ffffff"),
  ];
  const joined = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return joined;
}

/**
 * Turns a flat shape to the camera in the graphics card, so that instances need no
 * work each frame. Each sits at one depth, so a nearer dot's edge covers a farther dot.
 */
function faceCamera(shader: { vertexShader: string }) {
  shader.vertexShader = shader.vertexShader.replace(
    "#include <project_vertex>",
    `vec4 centre = vec4(0.0, 0.0, 0.0, 1.0);
    #ifdef USE_INSTANCING
      centre = instanceMatrix * centre;
    #endif
    vec4 mvPosition = modelViewMatrix * centre;
    mvPosition.xy += transformed.xy * length(modelMatrix[0].xyz);
    gl_Position = projectionMatrix * mvPosition;`
  );
}

type Scene = ReturnType<typeof createScene>;

function createScene(
  holder: HTMLDivElement,
  renderer: THREE.WebGLRenderer,
  onHover: (point: MapPoint | null) => void
) {
  const canvas = renderer.domElement;
  renderer.setClearColor("#ffffff");
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FIELD_OF_VIEW, 1, 0.1, 50);
  camera.position.set(0.45, 0.35, 1).setLength(CAMERA_DISTANCE);

  const controls = new OrbitControls(camera, canvas);
  const damping = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  controls.enableDamping = damping;
  controls.enablePan = false;
  controls.minDistance = 1.5;
  controls.maxDistance = 9;
  controls.update();
  controls.saveState();

  // Shapes and paints shared by every set of points.
  const geometries = {
    other: dot("other", 16),
    mine: dot("mine", 24),
    focus: dot("focus", 4, EDGE * 2),
    ring: paint(new THREE.RingGeometry(0.1, 0.125, 32), RING_COLOR),
    cube: new THREE.BoxGeometry(2, 2, 2),
  };
  const facing = (onTop: boolean) => {
    // On top: drawn over everything before it, so plain dots never hide it.
    const material = new THREE.MeshBasicMaterial({
      vertexColors: true,
      depthTest: !onTop,
      depthWrite: !onTop,
    });
    material.onBeforeCompile = faceCamera;
    return material;
  };
  const materials = {
    plain: facing(false),
    onTop: facing(true),
    cube: new THREE.LineBasicMaterial({ color: "#d1d5db" }),
  };

  const cubeEdges = new THREE.EdgesGeometry(geometries.cube);
  scene.add(new THREE.LineSegments(cubeEdges, materials.cube));
  const ring = new THREE.Mesh(geometries.ring, materials.onTop);
  ring.renderOrder = 3;
  ring.visible = false;
  scene.add(ring);
  const dots = new THREE.Group();
  scene.add(dots);

  let points: MapPoint[] = [];
  let positions: THREE.Vector3[] = [];
  let plain: THREE.InstancedMesh | null = null;
  let highlightId: string | undefined;
  /** Where the mouse rests, in pixels from the chart's corner. */
  let mouse: { x: number; y: number } | null = null;
  /** The dog last tapped, held by id: the map may turn away from where the finger was. */
  let tapped: string | undefined;
  let hovered: string | undefined;
  let frame = 0;

  // Only dogs with a name can be picked: the others have nothing to show.
  const find = (at: { x: number; y: number }, reach: number) => {
    const { clientWidth: width, clientHeight: height } = holder;
    const pixelsPerUnit = height / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const spot = new THREE.Vector3();
    const named = points.flatMap((point, i) => (point.name ? [{ point, at: positions[i] }] : []));
    const spots = named.map(({ point, at }) => {
      const size = (RADIUS[point.kind] * pixelsPerUnit) / camera.position.distanceTo(at);
      spot.copy(at).project(camera);
      return {
        x: ((spot.x + 1) / 2) * width,
        y: ((1 - spot.y) / 2) * height,
        size,
        rank: MARKS[point.kind].rank,
      };
    });
    return named[pickNearest(spots, at.x, at.y, reach)]?.point;
  };
  const pick = () => {
    const found = mouse ? find(mouse, MOUSE_REACH) : points.find((p) => p.id && p.id === tapped);
    if (found?.id === hovered) return;
    hovered = found?.id;
    onHover(found ?? null);
  };

  const draw = () => {
    frame = 0;
    // With damping, this moves the camera on and asks for another frame until it is still.
    controls.update();
    renderer.render(scene, camera);
    pick();
  };
  const invalidate = () => {
    frame ||= requestAnimationFrame(draw);
  };
  controls.addEventListener("change", invalidate);

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = holder;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // On a tall, narrow chart, widen the view so the sides of the map stay in it.
    const half = Math.tan(THREE.MathUtils.degToRad(FIELD_OF_VIEW / 2));
    camera.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(half / Math.min(1, camera.aspect)));
    camera.updateProjectionMatrix();
    invalidate();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(holder);

  const at = (event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  let pressed: { x: number; y: number } | null = null;
  const onDown = (event: PointerEvent) => {
    pressed = at(event);
    if (event.pointerType === "touch") mouse = null;
  };
  const onMove = (event: PointerEvent) => {
    // A finger dragging turns the map, and the tapped dog stays picked.
    if (event.pointerType === "touch") return;
    tapped = undefined;
    // No names while dragging.
    mouse = event.buttons ? null : at(event);
    pick();
  };
  const onUp = (event: PointerEvent) => {
    const now = at(event);
    // A click or a tap, not the end of a drag.
    const clicked = pressed && Math.hypot(now.x - pressed.x, now.y - pressed.y) < 6;
    pressed = null;
    if (clicked && event.pointerType === "touch") tapped = find(now, TOUCH_REACH)?.id;
    else if (clicked) mouse = now;
    pick();
  };
  const onLeave = (event: PointerEvent) => {
    // A finger "leaves" as soon as it lifts, which must not undo its tap.
    if (event.pointerType === "touch") return;
    mouse = null;
    pick();
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointerleave", onLeave);

  const placeRing = () => {
    const index = highlightId ? points.findIndex((p) => p.id === highlightId) : -1;
    ring.visible = index >= 0;
    if (index >= 0) {
      ring.position.copy(positions[index]);
      ring.scale.setScalar(points[index].kind === "focus" ? 1.5 : 1);
    }
    invalidate();
  };

  return {
    setPoints(next: MapPoint[]) {
      points = next;
      positions = fitPoints(next).map(({ x, y, z }) => new THREE.Vector3(x, y, z));
      plain?.dispose();
      dots.clear();

      const others = positions.filter((_, i) => points[i].kind === "other");
      plain = new THREE.InstancedMesh(geometries.other, materials.plain, others.length);
      const matrix = new THREE.Matrix4();
      others.forEach((p, i) => plain!.setMatrixAt(i, matrix.setPosition(p)));
      dots.add(plain);

      points.forEach(({ kind }, i) => {
        if (kind === "other") return;
        const mesh = new THREE.Mesh(geometries[kind], materials.onTop);
        mesh.position.copy(positions[i]);
        mesh.renderOrder = MARKS[kind].rank;
        dots.add(mesh);
      });
      // The order of the points changes with every request, so look again under the pointer.
      placeRing();
    },
    setHighlight(id: string | undefined) {
      highlightId = id;
      placeRing();
    },
    /** Drops what the mouse or a tap picked, for a choice made elsewhere. */
    forget() {
      mouse = null;
      tapped = undefined;
      hovered = undefined;
    },
    /** Turns the camera around the map, and moves it nearer or farther. */
    move(across: number, up: number, zoom: number) {
      const spherical = new THREE.Spherical().setFromVector3(camera.position);
      spherical.theta += across;
      spherical.phi += up;
      spherical.makeSafe();
      spherical.radius = THREE.MathUtils.clamp(
        spherical.radius * zoom,
        controls.minDistance,
        controls.maxDistance
      );
      camera.position.setFromSpherical(spherical);
      camera.lookAt(controls.target);
      invalidate();
    },
    reset() {
      // Without damping, one update uses up any turning still to come.
      controls.enableDamping = false;
      controls.update();
      controls.reset();
      controls.enableDamping = damping;
      invalidate();
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      controls.dispose();
      plain?.dispose();
      cubeEdges.dispose();
      Object.values(geometries).forEach((g) => g.dispose());
      Object.values(materials).forEach((m) => m.dispose());
      renderer.dispose();
      // Browsers allow only a few live contexts, so give this one back at once.
      renderer.forceContextLoss();
    },
  };
}

const KEYS: Record<string, [across: number, up: number, zoom: number]> = {
  ArrowLeft: [-TURN, 0, 1],
  ArrowRight: [TURN, 0, 1],
  ArrowUp: [0, -TURN, 1],
  ArrowDown: [0, TURN, 1],
  "+": [0, 0, 1 / ZOOM],
  "=": [0, 0, 1 / ZOOM],
  "-": [0, 0, ZOOM],
};

export function MapScene({
  points,
  onHover,
  highlightId,
  chosenId,
  onUnavailable,
}: MapViewProps & {
  /** The dog chosen from the list, which takes over from the pointer. */
  chosenId: string | undefined;
  /** WebGL cannot be had, or was lost. */
  onUnavailable(): void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const scene = useRef<Scene | null>(null);
  const hintId = useId();
  const callbacks = useRef({ onHover, onUnavailable });

  useEffect(() => {
    callbacks.current = { onHover, onUnavailable };
  });

  useEffect(() => {
    const element = holder.current!;
    // A new canvas each time: a disposed one cannot be given a context again.
    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 h-full w-full cursor-grab active:cursor-grabbing";
    const gl = canvas.getContext("webgl2", { antialias: true });
    if (!gl) {
      callbacks.current.onUnavailable();
      return;
    }
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, context: gl });
    } catch {
      callbacks.current.onUnavailable();
      return;
    }
    element.append(canvas);
    const onLost = () => callbacks.current.onUnavailable();
    canvas.addEventListener("webglcontextlost", onLost);
    const created = createScene(element, renderer, (point) => callbacks.current.onHover(point));
    scene.current = created;
    return () => {
      canvas.removeEventListener("webglcontextlost", onLost);
      created.dispose();
      canvas.remove();
      scene.current = null;
    };
  }, []);

  useEffect(() => scene.current?.setPoints(points), [points]);
  useEffect(() => scene.current?.setHighlight(highlightId), [highlightId]);
  useEffect(() => scene.current?.forget(), [chosenId]);

  return (
    <>
      <div
        ref={holder}
        tabIndex={0}
        role="application"
        aria-label={mapSummary(points)}
        aria-describedby={hintId}
        onKeyDown={(event) => {
          const move = KEYS[event.key];
          // Leave the browser's own shortcuts, such as zooming the page, alone.
          if (!move || event.metaKey || event.ctrlKey || event.altKey) return;
          event.preventDefault();
          scene.current?.move(...move);
        }}
        className="relative h-80 sm:h-[30rem] max-h-[70vh] rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900"
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p id={hintId} className="text-sm text-gray-600">
          Drag to rotate · scroll or pinch to zoom
          <span className="sr-only">. With the keyboard: arrow keys rotate, + and - zoom.</span>
        </p>
        <button type="button" className={BUTTON} onClick={() => scene.current?.reset()}>
          Reset view
        </button>
      </div>
    </>
  );
}
