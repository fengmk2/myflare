import { fetch } from 'void/client';
import './app.css';

const { message } = await fetch('/api/hello');
document.querySelector('#message')!.textContent = message;
