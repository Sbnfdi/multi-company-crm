import { useEffect, useRef } from 'react';
import * as THREE from 'three';

export default function OrbitalScene() {
  const host = useRef(null);
  useEffect(() => {
    const el = host.current; if (!el) return;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, el.clientWidth / el.clientHeight, .1, 100);
    camera.position.set(0, 0, 12);
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.7)); renderer.setSize(el.clientWidth, el.clientHeight); el.appendChild(renderer.domElement);
    const group = new THREE.Group(); scene.add(group);
    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(1.3, 2), new THREE.MeshPhysicalMaterial({ color: '#b9e7a3', roughness: .22, metalness: .12, transmission: .28, transparent: true, opacity: .8, wireframe: true })); group.add(core);
    const ringMat = new THREE.MeshBasicMaterial({ color: '#a8cd8b', transparent: true, opacity: .34, wireframe: true });
    for (let i = 0; i < 4; i++) { const ring = new THREE.Mesh(new THREE.TorusGeometry(2.25 + i * .27, .006, 3, 140), ringMat); ring.rotation.set(.55 + i * .27, .2 + i * .42, i * .36); group.add(ring); }
    const points = new THREE.BufferGeometry(); const positions = new Float32Array(260 * 3);
    for (let i = 0; i < 260; i++) { const r = 2.6 + Math.random() * 2.5, a = Math.random() * Math.PI * 2; positions[i*3]=Math.cos(a)*r; positions[i*3+1]=(Math.random()-.5)*4; positions[i*3+2]=Math.sin(a)*r; }
    points.setAttribute('position', new THREE.BufferAttribute(positions, 3)); group.add(new THREE.Points(points, new THREE.PointsMaterial({ color: '#c3dbaa', size: .025, transparent: true, opacity: .7 })));
    scene.add(new THREE.AmbientLight('#d7e9c6', 2));
    let frame; const pointer = { x: 0, y: 0 };
    const move = e => { const b = el.getBoundingClientRect(); pointer.x = (e.clientX-b.left)/b.width-.5; pointer.y=(e.clientY-b.top)/b.height-.5; };
    el.addEventListener('pointermove', move);
    const draw = () => { frame=requestAnimationFrame(draw); group.rotation.y += .0014; group.rotation.x += (pointer.y*.11-group.rotation.x)*.025; group.rotation.y += (pointer.x*.1)*.008; renderer.render(scene,camera); };
    draw();
    const resize = () => { camera.aspect=el.clientWidth/el.clientHeight; camera.updateProjectionMatrix(); renderer.setSize(el.clientWidth,el.clientHeight); };
    const observer = new ResizeObserver(resize); observer.observe(el);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); el.removeEventListener('pointermove',move); renderer.dispose(); el.replaceChildren(); };
  }, []);
  return <div className="orbital" ref={host} aria-hidden="true" />;
}
